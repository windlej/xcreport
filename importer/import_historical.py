"""
importer/import_historical.py — loads the parsed historical state-team-title
archive into the schools + state_championships tables.

Usage (from repo root):
    # Connect to TURSO_DATABASE_URL when set, else the local SQLite DB.
    importer/.venv/bin/python importer/import_historical.py            # plan only
    importer/.venv/bin/python importer/import_historical.py --write    # write

Always emits:
    importer/statistics/parsed/state-champions.csv      — one row per title
    importer/statistics/parsed/schools-missing-ids.csv  — referenced schools
        that need an Athletic.net ID (new stubs get NEW_IMPORT, existing
        but ID-less schools get EXISTING_NO_ID).

Reconciliation: archive names go through importer/statistics/school_map.json
(which also canonicalizes historical aliases like "Joel Ferris" → "Ferris"
and "Port Townsend" → "East Jefferson") before matching the schools table.
Schools not in the registry are created as stubs (state=WA, no
athletic_net_id) and flagged in schools-missing-ids.csv for a future
Athletic.net ID backfill, so every championship row still links a school_id.
"""

from __future__ import annotations

import csv
import json
import os
import sys
import warnings as _warnings
from pathlib import Path

from importer import db
from importer.parse_historical import TITLE_CORRECTIONS, DEFAULT_SOURCE, parse_state_champions, summary

PARSED_DIR = Path(__file__).resolve().parent / "statistics" / "parsed"
STATE_CHAMPS_CSV = PARSED_DIR / "state-champions.csv"
SCHOOLS_MISSING_IDS_CSV = PARSED_DIR / "schools-missing-ids.csv"
SCHOOL_MAP_PATH = Path(__file__).resolve().parent / "statistics" / "school_map.json"
SOURCE_NAME = DEFAULT_SOURCE.name

# Years the parser only armed via TITLE_CORRECTIONS — imported with a note so
# the DB makes the provenance explicit without pretending the by-division
# table alone proved them.
CORRECTED_YEARS = {y for years in TITLE_CORRECTIONS.values() for y in years}


def _load_school_map():
    return json.loads(SCHOOL_MAP_PATH.read_text()) if SCHOOL_MAP_PATH.exists() else {}


def _normalize(text):
    # The archive's OCR/typography uses curly apostrophes (e.g. "Saint George’s");
    # fold to straight quotes so map lookup and slug matching stay consistent.
    return text.replace("\u2019", "'").replace("\u2018", "'")


def _canonical(school_map, name):
    return school_map.get(_normalize(name), name)


def _school_rows(conn, rows):
    """Resolve each row's canonical school to (school_id | None, canonical).
    Returns rows annotated with school_id, plus the ordered set of distinct
    canonical school names referenced."""
    school_map = _load_school_map()
    resolved = []
    referenced = []  # insertion-ordered distinct canonical names
    seen = set()
    for r in rows:
        canonical = _canonical(school_map, r["school"])
        row = {**r, "school": canonical}
        if canonical not in seen:
            seen.add(canonical)
            referenced.append(canonical)
        row["school_id"] = db.find_school_id(conn, canonical)
        resolved.append(row)
    return resolved, referenced


def _report(conn, annotated, referenced):
    missing = []
    id_less = []
    for name in referenced:
        sid = db.find_school_id(conn, name)
        if sid is None:
            missing.append(name)
        else:
            row = conn.execute("SELECT athletic_net_id FROM schools WHERE id = ?", (sid,)).fetchone()
            if row and row[0] is None:
                id_less.append(name)
    return missing, id_less


def _notes_for(season_year, gender, classification):
    for (_school, clazz, g), years in TITLE_CORRECTIONS.items():
        if clazz == classification and g == gender and season_year in years:
            return "title year added from document prose/MOST TEAM STATE TITLES count (see parse_historical.TITLE_CORRECTIONS)"
    return None


def main():
    write = "--write" in sys.argv

    rows, parse_warnings = parse_state_champions()
    print(summary(rows, parse_warnings))
    print()

    conn = db.connect()

    annotated, referenced = _school_rows(conn, rows)
    new_schools, id_less_schools = _report(conn, annotated, referenced)

    print(f"Schools referenced: {len(referenced)}")
    print(f"  existing in registry: {len(referenced) - len(new_schools)}")
    if new_schools:
        print(f"  NEW stubs to create: {', '.join(sorted(new_schools))}")
    if id_less_schools:
        print(f"  existing but no athletic_net_id: {', '.join(sorted(id_less_schools))}")
    print(f"Championships to load: {len(annotated)}")

    if not write:
        print("\nDRY RUN — no writes performed.")
        if new_schools:
            print("Run with --write to create stubs and load state_championships.")
        return

    _warnings.warn(
        "Writing to the connected database "
        + ("(Turso, from environment)" if os.environ.get("TURSO_DATABASE_URL") else "(local data/xcreport.db)")
    )

    with db.bulk(conn):
        for name in sorted(new_schools):
            print(f"  + school stub: {name}")
            db.upsert_school(conn, name, state="WA")

        # Stub schools didn't exist when _school_rows resolved school_id, so
        # backfill their ids now (championship rows must not be NULL-forked).
        for i, r in enumerate(annotated):
            if r["school_id"] is None:
                r["school_id"] = db.find_school_id(conn, r["school"])

        for r in annotated:
            print(
                f"  = championship: {r['season_year']} {r['classification']} {r['gender']} "
                f"{r['school']} (school_id={r['school_id']})"
            )
            db.upsert_state_championship(
                conn,
                season_year=r["season_year"],
                gender=r["gender"],
                classification=r["classification"],
                school_id=r["school_id"],
                school_name=r["school"],
                source_file=SOURCE_NAME,
                notes=_notes_for(r["season_year"], r["gender"], r["classification"]),
            )

    PARSED_DIR.mkdir(parents=True, exist_ok=True)
    with STATE_CHAMPS_CSV.open("w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=["season_year", "gender", "classification", "school", "school_id"])
        w.writeheader()
        for r in sorted(annotated, key=lambda r: (r["season_year"], r["classification"], r["gender"])):
            w.writerow(
                {
                    "season_year": r["season_year"],
                    "gender": r["gender"],
                    "classification": r["classification"],
                    "school": r["school"],
                    "school_id": r["school_id"] if r["school_id"] is not None else "",
                }
            )

    with SCHOOLS_MISSING_IDS_CSV.open("w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=["school", "status"])
        w.writeheader()
        for name in sorted(id_less_schools):
            w.writerow({"school": name, "status": "EXISTING_NO_ID"})
        for name in sorted(new_schools):
            w.writerow({"school": name, "status": "NEW_IMPORT"})

    print(f"\nWrote {STATE_CHAMPS_CSV.name} and {SCHOOLS_MISSING_IDS_CSV.name}.")


if __name__ == "__main__":
    main()