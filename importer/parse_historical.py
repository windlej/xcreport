"""
importer/parse_historical.py — parses the historical WIAA state team-title
archive out of the 2022 Washington Cross Country State Championships
statistical analysis document (the "TEAM STATE TITLES BY DIVISION" section).

Source file (text extraction of an ~80-page doc, c/o Will Woodward & Rod
Wilcox / King's XC):
    importer/statistics/2022 WASHINGTON CROSS COUNTRY STATE CHAM

The section (lines ~2875–3119) lists, per division (4A/3A/2A/1A/B) and
gender (BOYS/GIRLS), every school that has ever won a WIAA state team title
with the years it won, e.g.:

    8 – Joel Ferris – 1968, 1980, 1981, 2003, 2004, 2005, 2006, 2009
    15 – Mead – 1976, 88, 89, 90, 91, 92, 93, 94, 95, 96, 00, 01, 02, 07, 08
    9 – Bishop Blanchet – 1983, ‘84, ‘86, ‘91, ‘92, ‘01, 2002, 2004, 2021
    9 – Lakeside 9-mile falls – 1996, ‘97, ‘06, ‘08, ‘10, ‘11, ‘18, ‘19, 2021
    5 – Eisenhower 1989, 1994, 1999, 2000, 2010          (no dash before years)
    3 – Tri Cities Prep – last was 2010, 2011, 2012       ("last was" prose)

Returns normalized championship rows + data-quality warnings.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

STATS_DIR = Path(__file__).resolve().parent / "statistics"
DEFAULT_SOURCE = STATS_DIR / "2022 WASHINGTON CROSS COUNTRY STATE CHAM"
SCHOOL_MAP_PATH = STATS_DIR / "school_map.json"

KEY_LINE = "TEAM STATE TITLES BY DIVISION"
STOP_PREFIX = "PROGRESSION OF TITLES"

# Header of a gender+division subsection, e.g. "4A BOYS – 15 4A schools…"
DIVISION_HEADER_RE = re.compile(r"^(4A|3A|2A|1A|B)\s+(BOYS|GIRLS)\b")
COMBINED_HEADER_RE = re.compile(r"^(4A|3A|2A|1A|B)\s+COMBINED\b")
HEADER_TOTAL_TITLES_RE = re.compile(r"(\d{1,3})\s+total titles?")

# A title record row: count, then school name followed by a year list.
ROW_RE = re.compile(r"^(\d{1,2})\s*[–—-]+\s*(.+)$")

# A year token: 4-digit, 2-digit, or a quoted 2-digit ("'84", "’01", "‘99").
_YEAR = r"(?:[’'‘]\s*)?\d{2,4}"
# A trailing comma-separated run of year tokens, anchored at end-of-line.
TRAILING_YEARS_RE = re.compile(rf"((?:{_YEAR})(?:\s*,\s*(?:{_YEAR}))*)\s*$")

DASH_ONLY_LINE_RE = re.compile(r"^[–—-]\s*$")
YEAR_TOKEN_RE = re.compile(r"^\d{2,4}$")

# All years in the document fall in 1959–2022, so a bare 2-digit year is
# unambiguous: <=22 → 20xx, else 19xx.
CURRENT_CENTURY_CUTOFF = 22

# The by-division tables undercount three schools' title years (each counts 5
# but lists 4). The missing years are verifiable elsewhere IN THE SAME DOC:
#   - Gig Harbor 3A girls: "won it all in their first State meet (1980)"
#     (ALL-TIME GREATEST GIRLS' PROGRAMS profile).
#   - Bellarmine Prep 4A girls: "they would not win another state title until
#     2004" (GIRLS PROGRESSION prose) + "last was 2013".
#   - Newport Bellevue 4A girls: "last was 2007" (MOST TEAM STATE TITLES).
# Keyed by (school, classification, gender) → extra title years.
TITLE_CORRECTIONS = {
    ("Gig Harbor", "3A", "F"): [1980],
    ("Bellarmine Prep", "4A", "F"): [2004],
    ("Newport Bellevue", "4A", "F"): [2007],
}


def _load_school_map():
    if not SCHOOL_MAP_PATH.exists():
        return {}
    return json.loads(SCHOOL_MAP_PATH.read_text())


def normalize_year(token):
    """Returns an int year for a bare/trimmed token ('84' → 1984, '09' → 2009)."""
    t = token.strip().strip("'‘’ \t")
    if not YEAR_TOKEN_RE.match(t):
        return None
    y = int(t)
    if len(t) == 4:
        return y
    return 2000 + y if y <= CURRENT_CENTURY_CUTOFF else 1900 + y


def split_year_string(text):
    """Splits a years fragment into normalized ints. Handles mixed formats:
    "1968, 1980" → [1968, 1980]; "88, 89, 00, 07" → [1988, 1989, 2000, 2007];
    "last was 2010, 2011, 2012" → strips the prose; "'84, '86" → [1984, 1986].
    Unparseable tokens are dropped (reported by the caller via count checks)."""
    years = []
    for part in text.split(","):
        m = re.search(_YEAR, part)
        if not m:
            continue
        y = normalize_year(m.group(0))
        if y is not None:
            years.append(y)
    return sorted(set(years))


def _school_name_from_fragment(fragment):
    """Strips trailing separators / prose from the school side of a row."""
    name = fragment.strip()
    name = re.sub(r"[–—-]+\s*$", "", name).strip()
    name = re.sub(r"\blast was\s*$", "", name, flags=re.IGNORECASE).strip()
    name = re.sub(r"\s{2,}", " ", name).strip()
    return name


def parse_state_champions(text=None, source_file=None):
    """Parses the TEAM STATE TITLES BY DIVISION section.

    Returns (rows, warnings) where each row is:
        {season_year, gender, classification, school, place}
    classification is the archive's literal division ('4A'..'B') — the B
    division predates the modern 1B/2B split, so it is NOT rewritten.
    school is the archive's school name (pre name-map canonicalization);
    place is always 1 (the section only records champions).
    """
    text = text or DEFAULT_SOURCE.read_text(encoding="utf-8", errors="replace")
    lines = text.splitlines()

    rows = []
    warnings = []

    # Locate the section.
    try:
        start = next(i for i, ln in enumerate(lines) if ln.strip() == KEY_LINE)
    except StopIteration:
        warnings.append(f"Section header {KEY_LINE!r} not found — nothing parsed.")
        return rows, warnings

    curved = {"“": '"', "”": '"'}

    gender = None
    classification = None
    in_combined = False
    header_totals = None  # current subsection's stated "N total titles"
    declared_totals = {}  # subsection key → header-declared total titles

    for ln in lines[start + 1 :]:
        s = ln.strip()
        if not s or DASH_ONLY_LINE_RE.match(s):
            continue
        if s.startswith(STOP_PREFIX) or s.upper() == "PROGRESSION OF TITLES":
            break

        combined = COMBINED_HEADER_RE.match(s)
        if combined:
            in_combined = True
            gender = None
            continue

        hdr = DIVISION_HEADER_RE.match(s)
        if hdr:
            classification = hdr.group(1)
            gender = "F" if hdr.group(2) == "GIRLS" else "M"
            in_combined = False
            m = HEADER_TOTAL_TITLES_RE.search(s)
            header_totals = int(m.group(1)) if m else None
            declared_totals[(classification, gender)] = header_totals
            continue

        if in_combined:
            continue  # combined-program summaries ("12 boys, 9 girls") — not title years

        if gender is None:
            continue

        m = ROW_RE.match(s)
        if not m:
            warnings.append(f"Unparsed line: {s!r}")
            continue
        count = int(m.group(1))
        rest = m.group(2)

        # Pull the trailing year list off the end; everything before it is school.
        ym = TRAILING_YEARS_RE.search(rest)
        if not ym:
            warnings.append(f"No year list on line: {s!r}")
            continue
        years = split_year_string(ym.group(1))
        school = _school_name_from_fragment(rest[: ym.start()])

        if not school:
            warnings.append(f"Empty school name on line: {s!r}")
            continue
        if not years:
            warnings.append(f"No years parsed on line: {s!r}")
            continue

        if len(years) != count:
            warnings.append(
                f"COUNT MISMATCH {classification} {gender}: '{school}' lists {count} "
                f"titles but {len(years)} years: {', '.join(map(str, years))}"
            )

        for year in years:
            rows.append(
                {
                    "season_year": year,
                    "gender": gender,
                    "classification": classification,
                    "school": school,
                    "place": 1,
                }
            )

        if header_totals:
            header_totals -= len(years)
            if header_totals < 0:
                warnings.append(
                    f"Division total exceeded for {classification} {gender}: "
                    f"parsed {len(years)} years for {school!r} beyond the header's total."
                )

    # Apply verified title-year corrections for the doc's own undercounts.
    by_key = {}
    for r in rows:
        by_key.setdefault((r["school"], r["classification"], r["gender"]), []).append(r["season_year"])
    for (school, classification, gender), extra in TITLE_CORRECTIONS.items():
        key = (school, classification, gender)
        existing = sorted(set(by_key.get(key, [])))
        added = [y for y in extra if y not in existing]
        if not existing:
            warnings.append(f"Correction target not found: {school} {classification} {gender}")
        elif not added:
            warnings.append(f"Correction already present for {school} {classification} {gender}")
        else:
            for year in added:
                rows.append(
                    {
                        "season_year": year,
                        "gender": gender,
                        "classification": classification,
                        "school": school,
                        "place": 1,
                    }
                )
            warnings.append(
                f"Corrected {school} ({classification}, {gender}): added missing title "
                f"year(s) {', '.join(map(str, added))} verified elsewhere in the document."
            )

    # Reconcile the header-declared "N total titles" against what we recorded
    # (after corrections). 4A F (46) and 3A F (37) reconcile once corrections
    # land; 1A M declares 48 but only 47 exist (verified against the document's
    # own MOST TEAM STATE TITLES list) — a source typo to surface, not fill.
    actual = {}
    for r in rows:
        actual[(r["classification"], r["gender"])] = actual.get((r["classification"], r["gender"]), 0) + 1
    for key, declared in sorted(declared_totals.items()):
        if declared is None:
            continue
        n = actual.get(key, 0)
        if n != declared:
            warnings.append(
                f"Division total {key[0]} {key[1]}: header declares {declared} title(s) "
                f"but {n} are recorded."
            )

    return rows, warnings


def summary(rows, warnings=None):
    """Human-readable dry-run summary of parsed championship rows."""
    warnings = warnings or []
    by_div = {}
    for r in rows:
        key = (r["gender"], r["classification"])
        by_div[key] = by_div.get(key, 0) + 1
    schools = sorted({r["school"] for r in rows})

    out = []
    out.append(f"Parsed {len(rows)} state championships from {DEFAULT_SOURCE.name}:")
    for (g, c), n in sorted(by_div.items()):
        out.append(f"  {c} {g}: {n} title(s)")
    if warnings:
        out.append(f"\n{len(warnings)} warning(s):")
        for w in warnings[:40]:
            out.append(f"  ! {w}")
        if len(warnings) > 40:
            out.append(f"  … and {len(warnings) - 40} more")
    out.append(f"\n{len(schools)} unique schools referenced.")
    return "\n".join(out)


if __name__ == "__main__":
    import sys

    rows, warnings = parse_state_champions()
    print(summary(rows, warnings))
    if "--verbose" in sys.argv:
        for r in rows:
            print(f"{r['season_year']} {r['classification']} {r['gender']} {r['school']}")