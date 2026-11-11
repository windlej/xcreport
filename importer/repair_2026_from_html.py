#!/usr/bin/env python3
"""
repair_2026_from_html.py — rebuild the 2026 results from the saved
Athletic.net HTML snapshots in scraper/2026-meets/.

Why this exists (2026-11): the enriched WIAA CSVs that seeded the 2025/2026
athlete table shipped an athlete_id column that was shifted relative to the
name column (Miro Parr-Coffin's row carried Quenton Lanese's ID, Stejer
Franklin's carried Isaac Benjamin's, etc.). The importer used to trust the ID
first, so a 2026 capture could rewrite a different athlete's result — Quenton
Lanese ended up with a District 6 Championship row he never ran. The saved
HTML snapshots carry the correct names, schools, times, and (per Athletic.net)
IDs; this tool treats name + grad year as the identity, replaces each race's
results, and then rebuilds the athlete/school Athletic.net IDs from the
snapshots.

Usage:
  python repair_2026_from_html.py --dry-run
  python repair_2026_from_html.py
  python repair_2026_from_html.py --meet "District 6 Championship"

Reads the manifest at scraper/2026-meets/manifest.json. Runs against Turso
when TURSO_DATABASE_URL/TURSO_AUTH_TOKEN are set, else the local
data/xcreport.db.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db
from import_csv import is_wa_school_name
from race_filters import evaluate_race

REPO_ROOT = Path(__file__).resolve().parent.parent
MANIFEST_PATH = REPO_ROOT / "scraper" / "2026-meets" / "manifest.json"
BATCH = 500

ROW_RE = re.compile(
    r'<tr>\s*<td>(.*?)</td>\s*<td>(.*?)</td>\s*'
    r'<td class="athlete-name"><a href="/athlete/(\d+)/cross-country">(.*?)</a></td>\s*'
    r'<td></td>\s*<td>(.*?)</td>\s*<td></td>\s*'
    r'<td class="td-truncate"><a href="/team/(\d+)/cross-country">(.*?)</a></td>\s*</tr>',
    re.S,
)
H5_RE = re.compile(r'<h5><a href="([^"]*)">(.*?)</a></h5>', re.S)
HEADER_RE = re.compile(r'^[\d,.]+\s*(?:Meters?|Miles?|K|km)\s+(.+)$', re.I)
CLASSIFICATION_RE = re.compile(r'^(\d[AB](?:/\d[AB])?)$', re.I)


def strip_tags(s: str) -> str:
    return re.sub(r"<[^>]+>", "", s or "").strip()


def parse_time_seconds(raw: str):
    s = (raw or "").strip()
    m = re.match(r"^(\d+):(\d{2})(?:\.\d+)?$", s)
    if m:
        return int(m.group(1)) * 60 + int(m.group(2))
    try:
        return int(round(float(s)))
    except ValueError:
        return None


def parse_distance(header: str):
    m = re.match(r"^([\d,.]+)\s*(Meters?|Miles?|K|km)\b", header or "", re.I)
    if not m:
        return None
    value = float(m.group(1).replace(",", ""))
    unit = m.group(2).lower()
    if unit.startswith("meter"):
        return int(round(value))
    if unit.startswith("mile"):
        return int(round(value * 1609.344))
    return int(round(value * 1000))


def gender_from_header(header: str):
    for tok in re.split(r"[^A-Za-z]+", header or ""):
        if re.match(r"^(Boys|Boy|Mens|Men)$", tok, re.I):
            return "M"
        if re.match(r"^(Girls|Girl|Womens|Women)$", tok, re.I):
            return "F"
    return None


def parse_html(path: Path):
    html = path.read_text(encoding="utf-8")
    races = []
    # Each h4 opens a Men's/Women's Results section; each h5 is a race header.
    sections = re.split(r"<h4>", html)[1:]
    for sec in sections:
        sec_name, _, rest = sec.partition("</h4>")
        section_gender = gender_from_header(strip_tags(sec_name))
        parts = re.split(r'(<h5><a href="[^"]*">.*?</a></h5>)', rest, flags=re.S)
        for i in range(1, len(parts), 2):
            header_html = parts[i]
            body = parts[i + 1] if i + 1 < len(parts) else ""
            hm = H5_RE.search(header_html)
            if not hm:
                continue
            href, header = hm.group(1), strip_tags(hm.group(2))
            hmatch = HEADER_RE.match(header)
            if not hmatch:
                continue
            heat_label = hmatch.group(1).strip()
            gender = gender_from_header(header) or section_gender
            if not gender:
                continue
            classification = None
            for tok in re.split(r"[^A-Za-z0-9/]+", heat_label):
                if CLASSIFICATION_RE.match(tok):
                    classification = tok.upper()
                    break
            rows = []
            for rm in ROW_RE.finditer(body):
                place, grade, aid, name, time_text, team_id, school = rm.groups()
                place = int(place) if place.strip().isdigit() else None
                grade = int(grade) if grade.strip().isdigit() and 6 <= int(grade) <= 12 else None
                seconds = parse_time_seconds(time_text)
                name = name.strip()
                school = school.strip()
                if place is None or seconds is None or not name or not school:
                    continue
                rows.append(
                    {
                        "place": place,
                        "grade": grade,
                        "name": name,
                        "athlete_id": aid,
                        "school": school,
                        "team_id": team_id,
                        "time_seconds": seconds,
                    }
                )
            if rows:
                races.append(
                    {
                        "header": header,
                        "href": href,
                        "gender": gender,
                        "heat_label": heat_label,
                        "classification": classification,
                        "distance": parse_distance(header),
                        "rows": rows,
                    }
                )
    return races


def chunks(seq, n):
    for i in range(0, len(seq), n):
        yield seq[i : i + n]


def insert_results(conn, rows):
    """One multi-row INSERT per batch. libsql's Python executemany sends one
    statement per row over the remote link (seconds per row); a single
    VALUES(...),(...) statement is a single round-trip."""
    for chunk in chunks(rows, 200):
        placeholders = ",".join("(?,?,?,?,?,?,?,?)" for _ in chunk)
        sql = (
            "INSERT INTO results "
            "(race_id, meet_id, athlete_id, school_id, gender, grade, time_seconds, place) "
            f"VALUES {placeholders}"
        )
        params = [value for row in chunk for value in row]
        conn.execute(sql, params)


def batch_update_ids(conn, table: str, key_col: str, mappings: dict[str, str]):
    """Set athletic_net_id for many rows in a few CASE statements instead of
    one remote round-trip per row."""
    items = [(k, v) for k, v in mappings.items() if k and v]
    for chunk in chunks(items, 200):
        cases = " ".join("WHEN ? THEN ?" for _ in chunk)
        sql = (
            f"UPDATE {table} SET athletic_net_id = CASE {key_col} {cases} "
            f"ELSE athletic_net_id END WHERE {key_col} IN ({','.join('?' * len(chunk))})"
        )
        params = []
        for key, value in chunk:
            params.extend([key, value])
        params.extend(key for key, _ in chunk)
        conn.execute(sql, params)


def main():
    p = argparse.ArgumentParser(description="Rebuild 2026 results from saved Athletic.net HTML.")
    p.add_argument("--meet", help="Only this manifest meet name (default: all)")
    p.add_argument("--dry-run", action="store_true")
    args = p.parse_args()

    manifest = json.loads(MANIFEST_PATH.read_text())
    if args.meet:
        manifest = [e for e in manifest if e["meet"] == args.meet]
        if not manifest:
            p.error(f"No manifest entry named {args.meet!r}")

    conn = db.connect()
    meets = conn.execute("SELECT id, name, season_year, athletic_net_meet_id FROM meets").fetchall()
    meet_by_id = {str(r[3]): r for r in meets if r[3]}
    meet_by_name = {(r[1], r[2]): r for r in meets}

    races = conn.execute("SELECT id, meet_id, gender, heat_label FROM races").fetchall()
    race_by_key = {(r[1], r[2], r[3]): r[0] for r in races}

    schools = conn.execute("SELECT id, name, slug, athletic_net_id FROM schools").fetchall()
    school_by_name = {r[1]: r for r in schools}
    school_by_slug = {r[2]: r for r in schools}

    athletes = conn.execute("SELECT id, name, slug, grad_year, athletic_net_id FROM athletes").fetchall()
    athlete_by_slug = {r[2]: r for r in athletes}

    desired_athlete_ids: dict[str, str] = {}
    desired_school_ids: dict[str, str] = {}
    # A slug can collide for two same-name/same-class people; only trust an ID
    # when every snapshot agrees on it.
    athlete_id_candidates: dict[str, set[str]] = defaultdict(set)
    school_id_candidates: dict[str, set[str]] = defaultdict(set)

    total_rows = 0
    written_rows = 0
    skipped_rows = 0

    for entry in manifest:
        path = REPO_ROOT / "scraper" / entry["file"]
        if not path.exists():
            print(f"  !! missing file {path}")
            continue
        meet = meet_by_id.get(str(re.search(r"/meet/(\d+)", entry["url"]).group(1))) if re.search(r"/meet/(\d+)", entry["url"]) else None
        if meet is None:
            meet = meet_by_name.get((entry["meet"], entry.get("season", 2026)))
        if meet is None:
            print(f"  !! no DB meet for {entry['meet']} ({entry['date']})")
            continue
        meet_id, meet_name = meet[0], meet[1]
        season = int(entry.get("season") or entry["date"][:4])
        print(f"\n=== {meet_name} (meet #{meet_id}, {entry['date']}) ===")

        parsed = parse_html(path)
        for race in parsed:
            verdict = evaluate_race(race["heat_label"], race["distance"])
            if not verdict["keep"]:
                skipped_rows += len(race["rows"])
                continue
            gender = race["gender"]
            heat_label = race["heat_label"]
            race_id = race_by_key.get((meet_id, gender, heat_label))
            if race_id is None:
                if args.dry_run:
                    print(f"  + would create race {gender} {heat_label} ({race['distance']} m)")
                    race_id = -1
                else:
                    conn.execute(
                        "INSERT INTO races (meet_id, gender, classification, heat_label, distance_meters) VALUES (?, ?, ?, ?, ?)",
                        (meet_id, gender, race["classification"], heat_label, race["distance"]),
                    )
                    race_id = conn.execute(
                        "SELECT id FROM races WHERE meet_id = ? AND gender = ? AND heat_label = ?",
                        (meet_id, gender, heat_label),
                    ).fetchone()[0]
                    race_by_key[(meet_id, gender, heat_label)] = race_id
                    print(f"  + created race #{race_id} {gender} {heat_label}")

            # Dedupe by athlete identity within the race; the writer's UNIQUE
            # (race_id, athlete_id) would otherwise drop one silently.
            result_rows = []
            seen_athletes = set()
            for row in race["rows"]:
                total_rows += 1
                grad_year = season + (12 - row["grade"]) if row["grade"] else None
                slug = db.slugify(row["name"]) + (f"-{grad_year}" if grad_year else "")
                athlete = athlete_by_slug.get(slug)
                if athlete is None:
                    if args.dry_run:
                        athlete_id = -(len(athlete_by_slug) + 1)
                    else:
                        conn.execute(
                            "INSERT INTO athletes (name, slug, grad_year, gender, athletic_net_id) VALUES (?, ?, ?, ?, NULL)",
                            (row["name"], slug, grad_year, gender),
                        )
                        athlete_id = conn.execute("SELECT id FROM athletes WHERE slug = ?", (slug,)).fetchone()[0]
                    athlete = (athlete_id, row["name"], slug, grad_year, None)
                    athlete_by_slug[slug] = athlete
                athlete_id = athlete[0]
                if athlete_id in seen_athletes:
                    skipped_rows += 1
                    continue
                seen_athletes.add(athlete_id)
                athlete_id_candidates[slug].add(row["athlete_id"])

                school = school_by_name.get(row["school"]) or school_by_slug.get(db.slugify(row["school"]))
                if school is None:
                    if args.dry_run:
                        school_id = -(len(school_by_name) + 1)
                    else:
                        state = "WA" if is_wa_school_name(row["school"]) else ""
                        conn.execute(
                            "INSERT INTO schools (name, slug, state, is_wa_school, athletic_net_id) VALUES (?, ?, ?, ?, NULL)",
                            (row["school"], db.slugify(row["school"]), state, 1 if state == "WA" else 0),
                        )
                        school_id = conn.execute("SELECT id FROM schools WHERE slug = ?", (db.slugify(row["school"]),)).fetchone()[0]
                    school = (school_id, row["school"], db.slugify(row["school"]), None)
                    school_by_name[row["school"]] = school
                    school_by_slug[school[2]] = school
                school_id = school[0]
                school_id_candidates[school[2]].add(row["team_id"])

                result_rows.append(
                    (race_id, meet_id, athlete_id, school_id, gender, row["grade"], row["time_seconds"], row["place"])
                )

            if args.dry_run:
                print(f"  {gender} {heat_label}: {len(result_rows)} row(s) (would replace race #{race_id})")
                continue

            conn.execute("DELETE FROM results WHERE race_id = ?", (race_id,))
            insert_results(conn, result_rows)
            conn.commit()
            written_rows += len(result_rows)
            print(f"  {gender} {heat_label}: replaced with {len(result_rows)} row(s)")

    # Only use IDs every snapshot agrees on; same-name/same-class athletes can
    # otherwise steal each other's IDs.
    for slug, ids in athlete_id_candidates.items():
        if len(ids) == 1:
            desired_athlete_ids[slug] = next(iter(ids))
    for slug, ids in school_id_candidates.items():
        if len(ids) == 1:
            desired_school_ids[slug] = next(iter(ids))

    print(f"\nParsed {total_rows} row(s); wrote {written_rows}; skipped {skipped_rows}.")
    print(f"Consistent athlete IDs: {len(desired_athlete_ids)}; school IDs: {len(desired_school_ids)}")

    if args.dry_run:
        print("--dry-run: no writes.")
        conn.close()
        return

    if desired_athlete_ids or desired_school_ids:
        # The 2025 CSV's ID columns are not trustworthy; replace the whole
        # athlete/school ID map with the one from the 2026 snapshots.
        print("Rebuilding athlete/school Athletic.net IDs from the snapshots...")
        conn.execute("UPDATE athletes SET athletic_net_id = NULL")
        conn.execute("UPDATE schools SET athletic_net_id = NULL")
        batch_update_ids(conn, "athletes", "slug", desired_athlete_ids)
        batch_update_ids(conn, "schools", "slug", desired_school_ids)
        conn.commit()

    conn.close()
    print("Done.")


if __name__ == "__main__":
    main()
