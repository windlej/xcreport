#!/usr/bin/env python3
"""Apply the user-reviewed outlier fixes from the database audit.

  - Austin Hilton: athlete gender M.
  - "Jr" result at Barbero (result #58627): delete; orphan athlete.
  - Chloe Winsor: use athletic_net_id 29570369 (the verified profile).
  - Rachel Ji: drop the wrong Kingston 2024 state-meet result.
  - Abigail Collier: drop the wrong White River 2023 state-meet result.
  - Split four same-name 2026 athletes by school, with the verified IDs:
      Liam Anderson, Landon Smith, Henry Howard, Luke Gibson.
  - Insert the three same-name second results that the dedupe dropped:
      Grace Williams, Blake Anderson, Lucas Liu.
"""

import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db
from db import slugify

REPO_ROOT = Path(__file__).resolve().parent.parent


def q(conn, sql, params=()):
    return conn.execute(sql, params).fetchall()


def one(conn, sql, params=()):
    return conn.execute(sql, params).fetchone()


def school_id(conn, name):
    row = one(conn, "SELECT id FROM schools WHERE name = ?", (name,))
    if row:
        return row[0]
    row = one(conn, "SELECT id FROM schools WHERE slug = ?", (slugify(name),))
    if row:
        return row[0]
    raise ValueError(f"school not found: {name!r}")


def enroll(conn, athlete_id, school_id):
    conn.execute(
        "INSERT OR IGNORE INTO athlete_enrollments (athlete_id, school_id, season_year, is_transfer) VALUES (?, ?, 2026, 0)",
        (athlete_id, school_id),
    )


def athlete_id(conn, slug):
    row = one(conn, "SELECT id FROM athletes WHERE slug = ?", (slug,))
    return row[0] if row else None


def create_athlete(conn, name, slug, grad_year, gender, an_id=None):
    conn.execute(
        "INSERT INTO athletes (name, slug, grad_year, gender, athletic_net_id) VALUES (?, ?, ?, ?, ?)",
        (name, slug, grad_year, gender, an_id),
    )
    return conn.execute("SELECT id FROM athletes WHERE slug = ?", (slug,)).fetchone()[0]


def find_meet(conn, name, season=2026):
    row = one(conn, "SELECT id FROM meets WHERE name = ? AND season_year = ?", (name, season))
    if not row:
        raise ValueError(f"meet not found: {name!r} {season}")
    return row[0]


def find_race(conn, meet_id, gender, heat_label):
    row = one(conn, "SELECT id FROM races WHERE meet_id = ? AND gender = ? AND heat_label = ?", (meet_id, gender, heat_label))
    if not row:
        raise ValueError(f"race not found: meet {meet_id} {gender} {heat_label!r}")
    return row[0]


def main():
    conn = db.connect()
    print("[db] target:", "Turso" if os.environ.get("TURSO_DATABASE_URL") else "local")

    # 1. Austin Hilton -> male
    conn.execute("UPDATE athletes SET gender = 'M' WHERE name = 'Austin Hilton' AND gender = 'F'")
    print("Austin Hilton gender set to M.")

    # 2. Remove the "Jr" junk result and orphan athlete.
    conn.execute("DELETE FROM results WHERE id = 58627")
    conn.execute("DELETE FROM athletes WHERE id = 302 AND NOT EXISTS (SELECT 1 FROM results WHERE athlete_id = 302)")
    print("Removed 'Jr' result (#58627) and orphan athlete.")

    # 3. Chloe Winsor ID -> 29570369
    owner = conn.execute("SELECT id FROM athletes WHERE athletic_net_id = '29570369'").fetchone()
    if owner:
        print(f"  WARN: 29570369 already owned by athlete #{owner[0]}; skipping")
    else:
        conn.execute("UPDATE athletes SET athletic_net_id = '29570369' WHERE name = 'Chloe Winsor' AND athletic_net_id = '29709978'")
        print("Chloe Winsor ID updated to 29570369.")

    # 4. Rachel Ji - drop the wrong Kingston 2024 state-meet result.
    conn.execute(
        """DELETE FROM results
           WHERE meet_id = (SELECT id FROM meets WHERE name = '2024 WIAA State XC Championships')
             AND athlete_id = (SELECT id FROM athletes WHERE name = 'Rachel Ji' AND slug = 'rachel-ji-2026')
             AND school_id = (SELECT id FROM schools WHERE name = 'Kingston')"""
    )
    # Also clear the ID on the athlete row? Keep Mead's ID; the row already has 23653021.
    conn.execute("UPDATE athletes SET athletic_net_id = '23653021' WHERE name = 'Rachel Ji' AND slug = 'rachel-ji-2026'")
    print("Rachel Ji Kingston 2024 result removed; ID set to 23653021 (Mead).")

    # 5. Abigail Collier - drop the wrong White River 2023 state-meet result.
    conn.execute(
        """DELETE FROM results
           WHERE meet_id = (SELECT id FROM meets WHERE name = '2023 WIAA State XC Championships')
             AND athlete_id = (SELECT id FROM athletes WHERE name = 'Abigail Collier' AND slug = 'abigail-collier-2025')
             AND school_id = (SELECT id FROM schools WHERE name = 'White River')"""
    )
    print("Abigail Collier White River 2023 result removed.")

    # 6. Split same-name 2026 athletes by school.
    # Liam Anderson: keep existing row for Steilacoom (ID 23405452); create Big Sky (ID 26446021).
    steilacoom_rid = conn.execute(
        """SELECT r.id FROM results r JOIN meets m ON r.meet_id = m.id JOIN schools s ON r.school_id = s.id
           WHERE r.athlete_id = (SELECT id FROM athletes WHERE name = 'Liam Anderson' AND slug = 'liam-anderson-2027')
             AND m.name = 'Mountain West Classic' AND s.name = 'Big Sky'"""
    ).fetchone()
    if steilacoom_rid:
        new_id = create_athlete(conn, "Liam Anderson", "liam-anderson-big-sky-2027", 2027, "M", "26446021")
        conn.execute("UPDATE results SET athlete_id = ? WHERE id = ?", (new_id, steilacoom_rid[0]))
        enroll(conn, new_id, school_id(conn, "Big Sky"))
        conn.execute("UPDATE athletes SET athletic_net_id = '23405452' WHERE name = 'Liam Anderson' AND slug = 'liam-anderson-2027'")
        print(f"Liam Anderson split: Mountain West result -> new athlete #{new_id} (Big Sky, ID 26446021); Steilacoom row ID 23405452.")
    else:
        print("  WARN: Liam Anderson Mountain West / Big Sky result not found.")

    # Landon Smith: keep existing row for Cascade (ID 29614471); create Sugar-Salem (ID 15764164).
    sugar_rid = conn.execute(
        """SELECT r.id FROM results r JOIN meets m ON r.meet_id = m.id JOIN schools s ON r.school_id = s.id
           WHERE r.athlete_id = (SELECT id FROM athletes WHERE name = 'Landon Smith' AND slug = 'landon-smith-2028')
             AND m.name = 'Mountain West Classic' AND s.name = 'Sugar-Salem'"""
    ).fetchone()
    if sugar_rid:
        new_id = create_athlete(conn, "Landon Smith", "landon-smith-sugar-salem-2028", 2028, "M", "15764164")
        conn.execute("UPDATE results SET athlete_id = ? WHERE id = ?", (new_id, sugar_rid[0]))
        enroll(conn, new_id, school_id(conn, "Sugar-Salem"))
        conn.execute("UPDATE athletes SET athletic_net_id = '29614471' WHERE name = 'Landon Smith' AND slug = 'landon-smith-2028'")
        print(f"Landon Smith split: Mountain West/Sugar-Salem result -> new athlete #{new_id} (ID 15764164); Cascade row ID 29614471.")
    else:
        print("  WARN: Landon Smith Sugar-Salem result not found.")

    # Henry Howard: keep existing row for Bonneville (ID 32708536); create Benson Tech (ID 30786932).
    benson_rid = conn.execute(
        """SELECT r.id FROM results r JOIN meets m ON r.meet_id = m.id JOIN schools s ON r.school_id = s.id
           WHERE r.athlete_id = (SELECT id FROM athletes WHERE name = 'Henry Howard' AND slug = 'henry-howard-2028')
             AND m.name = 'The Mook XC Invitational' AND s.name = 'Benson Tech'"""
    ).fetchone()
    if benson_rid:
        new_id = create_athlete(conn, "Henry Howard", "henry-howard-benson-tech-2028", 2028, "M", "30786932")
        conn.execute("UPDATE results SET athlete_id = ? WHERE id = ?", (new_id, benson_rid[0]))
        enroll(conn, new_id, school_id(conn, "Benson Tech"))
        conn.execute("UPDATE athletes SET athletic_net_id = '32708536' WHERE name = 'Henry Howard' AND slug = 'henry-howard-2028'")
        print(f"Henry Howard split: The Mook/Benson Tech result -> new athlete #{new_id} (ID 30786932); Bonneville row ID 32708536.")
    else:
        print("  WARN: Henry Howard Benson Tech result not found.")

    # Luke Gibson: keep row id 3519 (Walla Walla, ID 33057567). Create new rows for Lincoln (ID 27854052) and WPGA (ID 29817461).
    lincoln_rid = conn.execute(
        """SELECT r.id FROM results r JOIN meets m ON r.meet_id = m.id JOIN schools s ON r.school_id = s.id
           WHERE r.athlete_id = (SELECT id FROM athletes WHERE name = 'Luke Gibson' AND slug = 'luke-gibson-2027')
             AND m.name = 'NIKE -- HOLE IN THE WALL XC INVITATIONAL' AND s.name = 'Lincoln (Seattle)'"""
    ).fetchone()
    wpga_rid = conn.execute(
        """SELECT r.id FROM results r JOIN meets m ON r.meet_id = m.id JOIN schools s ON r.school_id = s.id
           WHERE r.athlete_id = (SELECT id FROM athletes WHERE name = 'Luke Gibson' AND slug = 'luke-gibson-2027')
             AND m.name = 'NIKE -- HOLE IN THE WALL XC INVITATIONAL' AND s.name = 'West Point Grey Academy'"""
    ).fetchone()
    if lincoln_rid:
        new_id = create_athlete(conn, "Luke Gibson", "luke-gibson-lincoln-seattle-2029", 2029, "M", "27854052")
        conn.execute("UPDATE results SET athlete_id = ? WHERE id = ?", (new_id, lincoln_rid[0]))
        enroll(conn, new_id, school_id(conn, "Lincoln (Seattle)"))
        print(f"Luke Gibson split: Hole in the Wall / Lincoln -> new athlete #{new_id} (ID 27854052).")
    if wpga_rid:
        new_id = create_athlete(conn, "Luke Gibson", "luke-gibson-west-point-grey-2029", 2029, "M", "29817461")
        conn.execute("UPDATE results SET athlete_id = ? WHERE id = ?", (new_id, wpga_rid[0]))
        enroll(conn, new_id, school_id(conn, "West Point Grey Academy"))
        print(f"Luke Gibson split: Hole in the Wall / WPGA -> new athlete #{new_id} (ID 29817461).")
    # Remove the now-orphaned grad-2027 Luke Gibson row if no results remain.
    conn.execute("DELETE FROM athletes WHERE id = (SELECT id FROM athletes WHERE name = 'Luke Gibson' AND slug = 'luke-gibson-2027') AND NOT EXISTS (SELECT 1 FROM results WHERE athlete_id = (SELECT id FROM athletes WHERE name = 'Luke Gibson' AND slug = 'luke-gibson-2027'))")
    conn.execute("UPDATE athletes SET athletic_net_id = '33057567' WHERE name = 'Luke Gibson' AND slug = 'luke-gibson-2029'")

    # 7. Insert the three same-name second results that the dedupe dropped.
    # Grace Williams - Mountain West JV Girls, place 279, Hillcrest, 29:18.5 (1758.5 -> 1758)
    meet_id = find_meet(conn, "Mountain West Classic")
    race_id = find_race(conn, meet_id, "F", "Junior Varsity Girls")
    school = school_id(conn, "Hillcrest")
    athlete = create_athlete(conn, "Grace Williams", "grace-williams-hillcrest-2029", 2029, "F", "29709978")
    conn.execute(
        "INSERT INTO results (race_id, meet_id, athlete_id, school_id, gender, grade, time_seconds, place) VALUES (?, ?, ?, ?, 'F', 9, 1758, 279)",
        (race_id, meet_id, athlete, school),
    )
    enroll(conn, athlete, school)
    print(f"Inserted Grace Williams (Hillcrest) at Mountain West JV Girls place 279.")

    # Blake Anderson - Live Nation JV, place 54, Chiawana, 22:21.9 (1341.9 -> 1341)
    meet_id = find_meet(conn, "Live Nation Invitational")
    race_id = find_race(conn, meet_id, "M", "JV")
    school = school_id(conn, "Chiawana")
    athlete = create_athlete(conn, "Blake Anderson", "blake-anderson-chiawana-2028", 2028, "M", None)
    conn.execute(
        "INSERT INTO results (race_id, meet_id, athlete_id, school_id, gender, grade, time_seconds, place) VALUES (?, ?, ?, ?, 'M', 10, 1341, 54)",
        (race_id, meet_id, athlete, school),
    )
    enroll(conn, athlete, school)
    print(f"Inserted Blake Anderson (Chiawana) at Live Nation JV place 54.")

    # Lucas Liu - Hole in the Wall Frosh/Soph, place 235, Skyline, 22:04.0 (1324)
    meet_id = find_meet(conn, "NIKE -- HOLE IN THE WALL XC INVITATIONAL")
    race_id = find_race(conn, meet_id, "M", "Men's Frosh/Soph")
    school = school_id(conn, "Skyline")
    conn.execute("UPDATE athletes SET athletic_net_id = NULL WHERE id = 15089")
    athlete = create_athlete(conn, "Lucas Liu", "lucas-liu-skyline-2029", 2029, "M", "33042384")
    conn.execute(
        "INSERT INTO results (race_id, meet_id, athlete_id, school_id, gender, grade, time_seconds, place) VALUES (?, ?, ?, ?, 'M', 9, 1324, 235)",
        (race_id, meet_id, athlete, school),
    )
    enroll(conn, athlete, school)
    print(f"Inserted Lucas Liu (Skyline) at Hole in the Wall Frosh/Soph place 235.")

    conn.commit()
    print("\nAll outlier fixes applied.")
    conn.close()


if __name__ == "__main__":
    main()
