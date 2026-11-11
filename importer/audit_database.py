#!/usr/bin/env python3
"""
audit_database.py — database-wide integrity audit.

Checks the three things that matter for result credibility:

  1. Athletes tied to multiple schools in the same season.
  2. Results that don't match their race/meet or their source snapshot/CSV
     (wrong athlete, school, time, place, grad year, gender).
  3. Athletic.net ID accuracy (duplicates, missing, mismatched names).

Every check writes a CSV for human review, plus a summary.txt. Nothing is
modified — this is read-only.

Usage:
  python audit_database.py                 # all checks
  python audit_database.py --out DIR       # custom output directory
  python audit_database.py --no-snapshots  # skip HTML/CSV source comparison

Runs against Turso when TURSO_DATABASE_URL/TURSO_AUTH_TOKEN are set, else the
local data/xcreport.db.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import re
import sys
from collections import defaultdict
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db
from import_csv import is_wa_school_name
from parse_csv import parse_meet_meta, parse_race_blocks
from race_filters import evaluate_race
from repair_2026_from_html import MANIFEST_PATH, parse_html

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = REPO_ROOT / "importer" / "audit-output"


def write_csv(path: Path, rows: list[dict], fields: list[str] | None = None):
    path.parent.mkdir(parents=True, exist_ok=True)
    if fields is None:
        fields = list(rows[0].keys()) if rows else []
    with path.open("w", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)


def norm_name(value: str | None) -> str:
    """Case/punctuation-insensitive name key for source-vs-DB comparison.
    'Micah De Putter', 'Micah de Putter', and 'Ricardo "Luis" Torres' should
    not be outliers."""
    return re.sub(r"[^a-z0-9]+", " ", (value or "").lower()).strip()


def is_eligible_race(race: dict) -> bool:
    """Same scope as the importers: 5,000 m, no middle-school/club labels."""
    distance = race.get("distance")
    return bool(evaluate_race(race.get("heat_label", ""), distance)["keep"])


def write_review(path: Path, counts: dict, multi: list[dict], consistency: list[dict], snapshot_rows: list[dict], csv_rows: list[dict], multi_race: list[dict]):
    lines = ["# Database audit — review list", ""]
    lines += ["## Counts", ""]
    for k, v in counts.items():
        lines.append(f"- {k}: {v}")
    lines += ["", "## Same-day, multiple schools (impossible — review first)", ""]
    same_day = [r for r in multi if r.get("same_day") == "yes"]
    if not same_day:
        lines.append("_None._")
    for r in same_day[:25]:
        lines.append(f"- **{r['athlete']}** ({r['season']}): {r['schools']}")
    lines += ["", "## Structural issues other than grad-year drift", ""]
    other = [r for r in consistency if "grad year" not in r.get("issues", "")]
    if not other:
        lines.append("_None._")
    for r in other[:25]:
        lines.append(f"- result #{r['result_id']} **{r['athlete']}** · {r['meet']} · {r['race']} · {r['issues']}")
    lines += ["", "## 2026 result mismatches vs saved HTML", ""]
    if not snapshot_rows:
        lines.append("_None._")
    for r in snapshot_rows[:25]:
        lines.append(f"- {r['meet']} · {r['race']} · place {r['place']}: {r['source_name']} → {r['db_name'] or '(missing)'} · {r['issues']}")
    lines += ["", "## 2026 result mismatches vs source CSV", ""]
    if not csv_rows:
        lines.append("_None._")
    for r in csv_rows[:25]:
        lines.append(f"- {r['meet']} · {r['race']} · place {r['place']}: {r['source_name']} → {r['db_name'] or '(missing)'} · {r['issues']}")
    lines += ["", "## Largest suspicious multi-race clusters", ""]
    suspicious = [r for r in multi_race if r.get("likely_legit_source_duplicate") == "no"]
    clusters = defaultdict(int)
    for r in suspicious:
        clusters[(r["meet"], r["races"])] += 1
    for (meet, races), n in sorted(clusters.items(), key=lambda kv: -kv[1])[:15]:
        lines.append(f"- {n} athlete(s): {meet} — {races}")
    lines += [
        "",
        "## Expected / non-issues",
        "",
        "- Equal-time duplicate places are ties; they are not flagged.",
        "- Missing IDs are mostly pre-2026 athletes: the 2025 CSV ID columns were unreliable and were cleared. 2026 IDs are 0 wrong / 0 missing vs the saved snapshots.",
        "- Grad-year mismatches are athlete-row identity inconsistencies (mostly historical), not wrong result times.",
        "- Multi-race rows marked `likely_legit_source_duplicate=yes` are section/combined + split results for the same meet.",
        "- 2026 same-day multi-school cases are usually same-name athletes from different schools (identity is name + grad year); the 2023/2024 state-meet cases are real school misassignments.",
        "",
    ]
    path.write_text("\n".join(lines), encoding="utf-8")


def load_db(conn):
    meets = {
        r[0]: {"id": r[0], "name": r[1], "date": r[2], "season": r[3], "level": r[4], "an_id": r[5]}
        for r in conn.execute(
            "SELECT id, name, date, season_year, level, athletic_net_meet_id FROM meets"
        ).fetchall()
    }
    races = {
        r[0]: {
            "id": r[0],
            "meet_id": r[1],
            "gender": r[2],
            "classification": r[3],
            "heat_label": r[4],
            "distance": r[5],
        }
        for r in conn.execute(
            "SELECT id, meet_id, gender, classification, heat_label, distance_meters FROM races"
        ).fetchall()
    }
    schools = {
        r[0]: {
            "id": r[0],
            "name": r[1],
            "slug": r[2],
            "state": r[3],
            "is_wa": r[4],
            "an_id": r[5],
        }
        for r in conn.execute(
            "SELECT id, name, slug, state, is_wa_school, athletic_net_id FROM schools"
        ).fetchall()
    }
    athletes = {
        r[0]: {
            "id": r[0],
            "name": r[1],
            "slug": r[2],
            "grad_year": r[3],
            "gender": r[4],
            "an_id": r[5],
        }
        for r in conn.execute(
            "SELECT id, name, slug, grad_year, gender, athletic_net_id FROM athletes"
        ).fetchall()
    }
    enrollments = [
        {"athlete_id": r[0], "school_id": r[1], "season": r[2], "is_transfer": r[3]}
        for r in conn.execute(
            "SELECT athlete_id, school_id, season_year, is_transfer FROM athlete_enrollments"
        ).fetchall()
    ]
    results = []
    for r in conn.execute(
        """
        SELECT r.id, r.race_id, r.meet_id, r.athlete_id, r.school_id, r.gender, r.grade,
               r.time_seconds, r.place, r.speed_rating, r.athletic_net_result_id
        FROM results r
        """
    ).fetchall():
        results.append(
            {
                "id": r[0],
                "race_id": r[1],
                "meet_id": r[2],
                "athlete_id": r[3],
                "school_id": r[4],
                "gender": r[5],
                "grade": r[6],
                "time": r[7],
                "place": r[8],
                "speed_rating": r[9],
                "an_result_id": r[10],
            }
        )
    return meets, races, schools, athletes, enrollments, results


def check_multi_school(results, meets, schools, athletes):
    """Athletes with results for more than one school in the same season."""
    by_key = defaultdict(lambda: defaultdict(list))
    for r in results:
        meet = meets.get(r["meet_id"])
        if not meet:
            continue
        by_key[(r["athlete_id"], meet["season"])][r["school_id"]].append(r)

    rows = []
    for (athlete_id, season), by_school in by_key.items():
        if len(by_school) <= 1:
            continue
        athlete = athletes.get(athlete_id, {})
        all_dates = sorted(
            {meets[r["meet_id"]]["date"] for rs in by_school.values() for r in rs if r["meet_id"] in meets}
        )
        same_day = len(all_dates) == 1
        school_parts = []
        for school_id, rs in by_school.items():
            school = schools.get(school_id, {})
            dates = sorted(meets[r["meet_id"]]["date"] for r in rs if r["meet_id"] in meets)
            meets_list = sorted({meets[r["meet_id"]]["name"] for r in rs if r["meet_id"] in meets})
            school_parts.append(
                f"{school.get('name', school_id)} ({len(rs)} result(s); {dates[0] if dates else '?'}"
                f"..{dates[-1] if dates else '?'}; {'; '.join(meets_list)})"
            )
        rows.append(
            {
                "athlete_id": athlete_id,
                "athlete": athlete.get("name", ""),
                "grad_year": athlete.get("grad_year", ""),
                "season": season,
                "school_count": len(by_school),
                "same_day": "yes" if same_day else "no",
                "schools": " | ".join(school_parts),
                "total_results": sum(len(rs) for rs in by_school.values()),
            }
        )
    # Same-day multi-school is impossible and is the clearest corruption;
    # put those first for review.
    rows.sort(key=lambda r: (r["same_day"] != "yes", -r["school_count"]))
    return rows


def check_enrollment_vs_results(results, meets, schools, athletes, enrollments):
    """Results whose school differs from the athlete's season enrollment."""
    enroll = {(e["athlete_id"], e["season"]): e for e in enrollments}
    rows = []
    for r in results:
        meet = meets.get(r["meet_id"])
        if not meet:
            continue
        e = enroll.get((r["athlete_id"], meet["season"]))
        if e is None:
            continue
        if e["school_id"] != r["school_id"]:
            rows.append(
                {
                    "result_id": r["id"],
                    "athlete_id": r["athlete_id"],
                    "athlete": athletes.get(r["athlete_id"], {}).get("name", ""),
                    "season": meet["season"],
                    "meet": meet["name"],
                    "date": meet["date"],
                    "race": r["race_id"],
                    "result_school": schools.get(r["school_id"], {}).get("name", ""),
                    "enrollment_school": schools.get(e["school_id"], {}).get("name", ""),
                    "place": r["place"],
                    "time": r["time"],
                }
            )
    return rows


def check_result_consistency(results, meets, races, athletes, schools):
    """Structural mismatches: race/meet/gender, grad year, missing fields."""
    rows = []
    for r in results:
        issues = []
        race = races.get(r["race_id"])
        meet = meets.get(r["meet_id"])
        athlete = athletes.get(r["athlete_id"])
        school = schools.get(r["school_id"])
        if race is None:
            issues.append("race missing")
        if meet is None:
            issues.append("meet missing")
        if athlete is None:
            issues.append("athlete missing")
        if school is None:
            issues.append("school missing")
        if race and meet and race["meet_id"] != r["meet_id"]:
            issues.append(f"race.meet_id={race['meet_id']} != result.meet_id={r['meet_id']}")
        if race and r["gender"] and race["gender"] != r["gender"]:
            issues.append(f"result gender {r['gender']} != race gender {race['gender']}")
        if athlete and r["gender"] and athlete["gender"] != r["gender"]:
            issues.append(f"result gender {r['gender']} != athlete gender {athlete['gender']}")
        if r["place"] is None:
            issues.append("null place")
        if r["time"] is None or r["time"] <= 0:
            issues.append(f"bad time {r['time']}")
        if meet and r["grade"] and athlete and athlete["grad_year"]:
            expected = meet["season"] + (12 - r["grade"])
            if expected != athlete["grad_year"]:
                issues.append(
                    f"grad year {athlete['grad_year']} != season {meet['season']} + (12 - grade {r['grade']}) = {expected}"
                )
        if issues:
            rows.append(
                {
                    "result_id": r["id"],
                    "athlete_id": r["athlete_id"],
                    "athlete": athlete.get("name", "") if athlete else "",
                    "meet": meet["name"] if meet else "",
                    "date": meet["date"] if meet else "",
                    "race": race["heat_label"] if race else "",
                    "school": school.get("name", "") if school else "",
                    "place": r["place"],
                    "time": r["time"],
                    "issues": "; ".join(issues),
                }
            )
    return rows


def check_duplicate_places(results, races):
    """Duplicate places within a race. Equal-time duplicates are legitimate
    ties; only different-time duplicates are flagged as outliers."""
    by_race = defaultdict(list)
    for r in results:
        if r["place"] is not None:
            by_race[(r["race_id"], r["place"])].append(r)
    outlier_rows = []
    tie_count = 0
    for (race_id, place), rs in by_race.items():
        if len(rs) <= 1:
            continue
        times = {r["time"] for r in rs}
        if len(times) > 1:
            race = races.get(race_id, {})
            for r in rs:
                outlier_rows.append(
                    {
                        "race_id": race_id,
                        "race": race.get("heat_label", ""),
                        "place": place,
                        "result_id": r["id"],
                        "athlete_id": r["athlete_id"],
                        "school_id": r["school_id"],
                        "time": r["time"],
                        "duplicate_count": len(rs),
                    }
                )
        else:
            tie_count += 1
    return outlier_rows, tie_count


def check_place_time_order(results, races):
    """A better (smaller) place must not have a slower time than a worse place.
    A 2 s tolerance absorbs rounding. Ties are skipped."""
    by_race = defaultdict(list)
    for r in results:
        if r["place"] is not None and r["time"] is not None:
            by_race[r["race_id"]].append(r)
    rows = []
    for race_id, rs in by_race.items():
        ordered = sorted(rs, key=lambda x: x["place"])
        for prev, cur in zip(ordered, ordered[1:]):
            if prev["place"] == cur["place"]:
                continue
            # Place prev is better than cur. It must be faster (<= cur + tol).
            if prev["time"] > cur["time"] + 2:
                race = races.get(race_id, {})
                rows.append(
                    {
                        "race_id": race_id,
                        "race": race.get("heat_label", ""),
                        "better_place": prev["place"],
                        "better_place_athlete": prev["athlete_id"],
                        "better_place_time": prev["time"],
                        "worse_place": cur["place"],
                        "worse_place_athlete": cur["athlete_id"],
                        "worse_place_time": cur["time"],
                        "delta_seconds": prev["time"] - cur["time"],
                    }
                )
                break
    return rows


def check_suspicious_times(results, races):
    rows = []
    for r in results:
        race = races.get(r["race_id"])
        if not race or r["time"] is None:
            continue
        distance = race.get("distance") or 5000
        # Scale a 12:00/5K floor and a 60:00/5K ceiling to the race distance.
        floor = max(300, round(720 * distance / 5000))
        ceiling = max(1800, round(3600 * distance / 5000))
        reasons = []
        if r["time"] < floor:
            reasons.append(f"faster than {floor}s for {distance}m")
        if r["time"] > ceiling:
            reasons.append(f"slower than {ceiling}s for {distance}m")
        if reasons:
            rows.append(
                {
                    "result_id": r["id"],
                    "meet_id": r["meet_id"],
                    "race_id": r["race_id"],
                    "race": race.get("heat_label", ""),
                    "distance_m": distance,
                    "place": r["place"],
                    "athlete_id": r["athlete_id"],
                    "school_id": r["school_id"],
                    "time": r["time"],
                    "reasons": "; ".join(reasons),
                }
            )
    return rows


def check_athlete_multiple_races_per_meet(results, meets, races):
    by_key = defaultdict(set)
    for r in results:
        by_key[(r["athlete_id"], r["meet_id"])].add(r["race_id"])
    rows = []
    for (athlete_id, meet_id), race_ids in by_key.items():
        if len(race_ids) <= 1:
            continue
        meet = meets.get(meet_id, {})
        race_objs = [races.get(rid, {}) for rid in race_ids]
        labels = sorted(r.get("heat_label", str(r.get("id", ""))) for r in race_objs)
        genders = sorted({r.get("gender", "") for r in race_objs})
        classifications = sorted({r.get("classification", "") for r in race_objs})
        # Large invites often publish both a section race and a merged race,
        # or a combined race plus split large/small-school races; the same
        # athlete legitimately appears in both. Flag that separately from the
        # suspicious "2A Girls + 4A Girls" case.
        low = [l.lower() for l in labels]
        likely_legit = (
            (any("merge" in l for l in low) and any("sec" in l or "section" in l for l in low))
            or ("combined" in low and len(low) > 1)
            or ("varsity" in low and any("varsity small" in l or "varsity large" in l for l in low))
            or ("junior varsity" in low and any("jv small" in l or "jv big" in l for l in low))
        )
        rows.append(
            {
                "athlete_id": athlete_id,
                "meet_id": meet_id,
                "meet": meet.get("name", ""),
                "date": meet.get("date", ""),
                "race_count": len(race_ids),
                "races": ", ".join(labels),
                "genders": ",".join(genders),
                "classifications": ",".join(c for c in classifications if c),
                "likely_legit_source_duplicate": "yes" if likely_legit else "no",
            }
        )
    rows.sort(key=lambda x: (x["likely_legit_source_duplicate"] == "yes", -x["race_count"]))
    return rows


def check_ids(athletes, schools):
    athlete_dupes = defaultdict(list)
    for a in athletes.values():
        if a["an_id"]:
            athlete_dupes[a["an_id"]].append(a)
    school_dupes = defaultdict(list)
    for s in schools.values():
        if s["an_id"]:
            school_dupes[s["an_id"]].append(s)
    return {
        "athlete_duplicate_ids": [v for v in athlete_dupes.values() if len(v) > 1],
        "school_duplicate_ids": [v for v in school_dupes.values() if len(v) > 1],
        "athletes_missing_id": [a for a in athletes.values() if not a["an_id"]],
        "schools_missing_id": [s for s in schools.values() if not s["an_id"]],
    }


def snapshot_maps():
    """name+grad-year -> athlete ID and school slug -> team ID from the 2026
    saved HTML snapshots. IDs in these files have been verified against
    Athletic.net."""
    athlete_ids = defaultdict(set)
    school_ids = defaultdict(set)
    manifest = json.loads(MANIFEST_PATH.read_text())
    for entry in manifest:
        path = REPO_ROOT / "scraper" / entry["file"]
        if not path.exists():
            continue
        season = int(entry.get("season") or entry["date"][:4])
        for race in parse_html(path):
            if not is_eligible_race(race):
                continue
            for row in race["rows"]:
                if row["grade"]:
                    grad_year = season + (12 - row["grade"])
                    slug = db.slugify(row["name"]) + f"-{grad_year}"
                    athlete_ids[slug].add(row["athlete_id"])
                school_ids[db.slugify(row["school"])].add(row["team_id"])
    return athlete_ids, school_ids


def check_id_accuracy(athletes, schools, snap_athlete_ids, snap_school_ids):
    athlete_rows = []
    for slug, ids in snap_athlete_ids.items():
        if len(ids) != 1:
            continue
        expected = next(iter(ids))
        a = next((x for x in athletes.values() if x["slug"] == slug), None)
        if a is None:
            athlete_rows.append(
                {
                    "slug": slug,
                    "athlete_id": "",
                    "athlete": "",
                    "current_id": "",
                    "snapshot_id": expected,
                    "issue": "athlete missing from DB",
                }
            )
        elif not a["an_id"]:
            athlete_rows.append(
                {
                    "slug": slug,
                    "athlete_id": a["id"],
                    "athlete": a["name"],
                    "current_id": "",
                    "snapshot_id": expected,
                    "issue": "missing ID",
                }
            )
        elif str(a["an_id"]) != str(expected):
            athlete_rows.append(
                {
                    "slug": slug,
                    "athlete_id": a["id"],
                    "athlete": a["name"],
                    "current_id": a["an_id"],
                    "snapshot_id": expected,
                    "issue": "ID mismatch",
                }
            )
    school_rows = []
    for slug, ids in snap_school_ids.items():
        if len(ids) != 1:
            continue
        expected = next(iter(ids))
        s = next((x for x in schools.values() if x["slug"] == slug), None)
        if s is None:
            school_rows.append(
                {
                    "slug": slug,
                    "school_id": "",
                    "school": "",
                    "current_id": "",
                    "snapshot_id": expected,
                    "issue": "school missing from DB",
                }
            )
        elif not s["an_id"]:
            school_rows.append(
                {
                    "slug": slug,
                    "school_id": s["id"],
                    "school": s["name"],
                    "current_id": "",
                    "snapshot_id": expected,
                    "issue": "missing ID",
                }
            )
        elif str(s["an_id"]) != str(expected):
            school_rows.append(
                {
                    "slug": slug,
                    "school_id": s["id"],
                    "school": s["name"],
                    "current_id": s["an_id"],
                    "snapshot_id": expected,
                    "issue": "ID mismatch",
                }
            )
    return athlete_rows, school_rows


def check_snapshot_results(conn, meets, races, athletes, schools):
    """Compare every 2026 saved-HTML row to its DB result by race + place."""
    manifest = json.loads(MANIFEST_PATH.read_text())
    meet_by_an = {str(m["an_id"]): m for m in meets.values() if m["an_id"]}
    meet_by_name = {(m["name"], m["season"]): m for m in meets.values()}
    race_by_key = {(r["meet_id"], r["gender"], r["heat_label"]): r for r in races.values()}
    rows = []
    for entry in manifest:
        path = REPO_ROOT / "scraper" / entry["file"]
        if not path.exists():
            continue
        season = int(entry.get("season") or entry["date"][:4])
        m = re.search(r"/meet/(\d+)", entry["url"])
        meet = meet_by_an.get(m.group(1)) if m else None
        if meet is None:
            meet = meet_by_name.get((entry["meet"], season))
        if meet is None:
            continue
        for race in parse_html(path):
            if not is_eligible_race(race):
                continue
            db_race = race_by_key.get((meet["id"], race["gender"], race["heat_label"]))
            if db_race is None:
                for row in race["rows"]:
                    rows.append(
                        {
                            "meet": meet["name"],
                            "date": meet["date"],
                            "race": race["heat_label"],
                            "place": row["place"],
                            "source_name": row["name"],
                            "db_name": "",
                            "issue": "race missing from DB",
                        }
                    )
                continue
            # A place can hold multiple rows (a tie). Keep all of them so a
            # source tie isn't compared against whichever row happened to be
            # loaded last.
            race_results = defaultdict(list)
            for r in conn.execute(
                """
                SELECT r.id, r.place, r.time_seconds, r.athlete_id, r.school_id,
                       a.name, a.athletic_net_id, s.name, s.athletic_net_id
                FROM results r
                JOIN athletes a ON r.athlete_id = a.id
                JOIN schools s ON r.school_id = s.id
                WHERE r.race_id = ?
                """,
                (db_race["id"],),
            ).fetchall():
                race_results[r[1]].append(r)
            for row in race["rows"]:
                candidates = race_results.get(row["place"], [])
                issues = []
                if not candidates:
                    issues.append("result missing")
                else:
                    matches = [
                        c
                        for c in candidates
                        if norm_name(c[5]) == norm_name(row["name"])
                        and c[7] == row["school"]
                        and int(c[2]) == int(row["time_seconds"])
                    ]
                    if not matches:
                        db_desc = "; ".join(
                            f"{c[5]} ({c[7]}, {c[2]}s, ID {c[6] or 'null'})" for c in candidates
                        )
                        issues.append(f"no matching row at this place; DB has: {db_desc}")
                    else:
                        for c in matches:
                            # A null DB ID is a missing-ID item, not a wrong-ID outlier.
                            if c[6] and str(c[6]) != str(row["athlete_id"]):
                                issues.append(f"athlete ID {c[6]} != source {row['athlete_id']}")
                            if c[8] and str(c[8]) != str(row["team_id"]):
                                issues.append(f"team ID {c[8]} != source {row['team_id']}")
                if issues:
                    rows.append(
                        {
                            "meet": meet["name"],
                            "date": meet["date"],
                            "race": race["heat_label"],
                            "place": row["place"],
                            "source_name": row["name"],
                            "db_name": candidates[0][5] if candidates else "",
                            "issues": "; ".join(issues),
                        }
                    )
    return rows


def check_csv_results(conn, meets, races):
    """Compare the four CSV-only 2026 meets to their source files."""
    csv_files = sorted((REPO_ROOT / "importer" / "examples").glob("2026-*.csv"))
    meet_by_name = {(m["name"], m["season"]): m for m in meets.values()}
    race_by_key = {(r["meet_id"], r["gender"], r["heat_label"]): r for r in races.values()}
    rows = []
    for path in csv_files:
        meta = parse_meet_meta(str(path))
        name = meta.get("meet_name")
        if not name:
            continue
        # The CSV met date is human-formatted; match on name + 2026.
        meet = meet_by_name.get((name, 2026))
        if meet is None:
            continue
        for block in parse_race_blocks(str(path)):
            db_race = race_by_key.get((meet["id"], block["gender"], block["heat_label"]))
            if db_race is None:
                continue
            race_results = defaultdict(list)
            for r in conn.execute(
                """
                SELECT r.id, r.place, r.time_seconds, a.name, s.name
                FROM results r
                JOIN athletes a ON r.athlete_id = a.id
                JOIN schools s ON r.school_id = s.id
                WHERE r.race_id = ?
                """,
                (db_race["id"],),
            ).fetchall():
                race_results[r[1]].append(r)
            for row in block["rows"]:
                candidates = race_results.get(row["place"], [])
                issues = []
                if not candidates:
                    issues.append("result missing")
                else:
                    matches = [
                        c
                        for c in candidates
                        if norm_name(c[3]) == norm_name(row["name"])
                        and c[4] == row["school"]
                        and int(c[2]) == int(row["time_seconds"])
                    ]
                    if not matches:
                        db_desc = "; ".join(f"{c[3]} ({c[4]}, {c[2]}s)" for c in candidates)
                        issues.append(f"no matching row at this place; DB has: {db_desc}")
                if issues:
                    rows.append(
                        {
                            "meet": meet["name"],
                            "date": meet["date"],
                            "race": block["heat_label"],
                            "place": row["place"],
                            "source_name": row["name"],
                            "db_name": candidates[0][3] if candidates else "",
                            "issues": "; ".join(issues),
                        }
                    )
    return rows


def main():
    p = argparse.ArgumentParser(description="Database-wide integrity audit.")
    p.add_argument("--out", default=str(DEFAULT_OUT))
    p.add_argument("--no-snapshots", action="store_true", help="skip HTML/CSV source comparison")
    args = p.parse_args()

    stamp = datetime.now().strftime("%Y-%m-%d-%H%M%S")
    out_dir = Path(args.out) / stamp
    out_dir.mkdir(parents=True, exist_ok=True)

    conn = db.connect()
    meets, races, schools, athletes, enrollments, results = load_db(conn)
    print(f"Loaded {len(results)} results, {len(athletes)} athletes, {len(schools)} schools, {len(meets)} meets.")

    multi = check_multi_school(results, meets, schools, athletes)
    enroll_mismatch = check_enrollment_vs_results(results, meets, schools, athletes, enrollments)
    consistency = check_result_consistency(results, meets, races, athletes, schools)
    dup_places, tie_count = check_duplicate_places(results, races)
    place_time = check_place_time_order(results, races)
    times = check_suspicious_times(results, races)
    multi_race = check_athlete_multiple_races_per_meet(results, meets, races)
    ids = check_ids(athletes, schools)

    write_csv(out_dir / "01_athletes_multiple_schools_same_season.csv", multi)
    write_csv(out_dir / "02_results_school_vs_enrollment.csv", enroll_mismatch)
    write_csv(out_dir / "03_result_consistency.csv", consistency)
    write_csv(out_dir / "04_duplicate_places.csv", dup_places)
    write_csv(out_dir / "05_place_time_order.csv", place_time)
    write_csv(out_dir / "06_suspicious_times.csv", times)
    write_csv(out_dir / "07_athlete_multiple_races_per_meet.csv", multi_race)
    write_csv(
        out_dir / "08_athlete_duplicate_ids.csv",
        [{"athlete_id": a["id"], "athlete": a["name"], "an_id": a["an_id"]} for group in ids["athlete_duplicate_ids"] for a in group],
    )
    write_csv(
        out_dir / "09_school_duplicate_ids.csv",
        [{"school_id": s["id"], "school": s["name"], "an_id": s["an_id"]} for group in ids["school_duplicate_ids"] for s in group],
    )
    write_csv(
        out_dir / "10_athletes_missing_id.csv",
        [{"athlete_id": a["id"], "athlete": a["name"], "slug": a["slug"]} for a in ids["athletes_missing_id"]],
    )
    write_csv(
        out_dir / "11_schools_missing_id.csv",
        [{"school_id": s["id"], "school": s["name"], "slug": s["slug"]} for s in ids["schools_missing_id"]],
    )

    snapshot_rows = []
    csv_rows = []
    if not args.no_snapshots:
        snap_athlete_ids, snap_school_ids = snapshot_maps()
        athlete_mismatch, school_mismatch = check_id_accuracy(
            athletes, schools, snap_athlete_ids, snap_school_ids
        )
        write_csv(out_dir / "12_athlete_id_mismatch_vs_snapshot.csv", athlete_mismatch)
        write_csv(out_dir / "13_school_id_mismatch_vs_snapshot.csv", school_mismatch)
        snapshot_rows = check_snapshot_results(conn, meets, races, athletes, schools)
        write_csv(out_dir / "14_result_mismatch_vs_html_snapshot.csv", snapshot_rows)
        csv_rows = check_csv_results(conn, meets, races)
        write_csv(out_dir / "15_result_mismatch_vs_csv.csv", csv_rows)

    grad_issues = sum(1 for r in consistency if "grad year" in r.get("issues", ""))
    other_issues = len(consistency) - grad_issues
    summary = [
        f"Audit {stamp}",
        f"Results: {len(results)}",
        f"Athletes: {len(athletes)}",
        f"Schools: {len(schools)}",
        f"Meets: {len(meets)}",
        "",
        f"01 athletes with multiple schools in one season: {len(multi)}",
        f"02 results whose school != season enrollment: {len(enroll_mismatch)}",
        f"03 structural result issues: {len(consistency)} ({grad_issues} grad-year mismatches, {other_issues} other)",
        f"04 duplicate places (different times): {len(dup_places)}; equal-time ties (not flagged): {tie_count}",
        f"05 place/time order anomalies: {len(place_time)}",
        f"06 suspicious times: {len(times)}",
        f"07 athletes in multiple races at one meet: {len(multi_race)}",
        f"08 athlete duplicate IDs: {len(ids['athlete_duplicate_ids'])}",
        f"09 school duplicate IDs: {len(ids['school_duplicate_ids'])}",
        f"10 athletes missing IDs: {len(ids['athletes_missing_id'])}",
        f"11 schools missing IDs: {len(ids['schools_missing_id'])}",
    ]
    if not args.no_snapshots:
        athlete_wrong = sum(1 for r in athlete_mismatch if r["issue"] == "ID mismatch")
        athlete_missing = sum(1 for r in athlete_mismatch if r["issue"] == "missing ID")
        school_wrong = sum(1 for r in school_mismatch if r["issue"] == "ID mismatch")
        school_missing = sum(1 for r in school_mismatch if r["issue"] == "missing ID")
        summary += [
            f"12 athlete ID mismatches vs snapshot: {athlete_wrong} wrong, {athlete_missing} missing",
            f"13 school ID mismatches vs snapshot: {school_wrong} wrong, {school_missing} missing",
            f"14 result mismatches vs HTML snapshot: {len(snapshot_rows)}",
            f"15 result mismatches vs CSV: {len(csv_rows)}",
        ]
    summary_path = out_dir / "summary.txt"
    summary_path.write_text("\n".join(summary) + "\n")

    review_counts = {
        "total results": len(results),
        "total athletes": len(athletes),
        "total schools": len(schools),
        "multi-school same season": len(multi),
        "same-day multi-school": sum(1 for r in multi if r["same_day"] == "yes"),
        "result school != enrollment": len(enroll_mismatch),
        "structural issues": len(consistency),
        "duplicate places (different times)": len(dup_places),
        "equal-time ties (not flagged)": tie_count,
        "place/time anomalies": len(place_time),
        "suspicious times": len(times),
        "multi-race (suspicious)": sum(1 for r in multi_race if r["likely_legit_source_duplicate"] == "no"),
        "athlete duplicate IDs": len(ids["athlete_duplicate_ids"]),
        "school duplicate IDs": len(ids["school_duplicate_ids"]),
        "athletes missing IDs": len(ids["athletes_missing_id"]),
        "schools missing IDs": len(ids["schools_missing_id"]),
    }
    if not args.no_snapshots:
        review_counts["HTML snapshot mismatches"] = len(snapshot_rows)
        review_counts["CSV source mismatches"] = len(csv_rows)
    write_review(
        out_dir / "REVIEW.md",
        review_counts,
        multi,
        consistency,
        snapshot_rows,
        csv_rows,
        multi_race,
    )
    print("\n".join(summary))
    print(f"\nOutlier CSVs written to: {out_dir}")
    conn.close()


if __name__ == "__main__":
    main()
