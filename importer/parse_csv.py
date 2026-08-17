"""
importer/parse_csv.py — parses a spreadsheet-exported CSV of Athletic.net
results into race blocks (gender + heat label + rows), mirroring
splitIntoRaceBlocks/parseRow in scraper/src/parsePastedResults.ts.

Expected source: paste the visible results text from an Athletic.net
results page into a spreadsheet app (Excel/Numbers/Sheets) — pasting
splits it into columns reliably, since the source is tab-delimited — then
export as CSV. A "/results/all"-style page dumps every race in the meet
as one sheet, with each race's own header row (e.g. "5,000 Meters Boys
Varsity") and "Official Team Scores"/team-total rows mixed in above its
individual results; this splits on those header rows the same way the
TypeScript paste importer does.

Column ORDER isn't assumed fixed: each row's cells are matched by content
pattern (an unambiguous time-like cell, a place-like cell, a grade-like
cell), with whatever's left treated as [name, ...school words] — the same
heuristic already verified against a real Athletic.net copy-paste.

KNOWN RISK, not yet verified against a real export: spreadsheet apps
sometimes auto-reformat text that looks like a time (e.g. "15:25.85") into
an actual time/duration value, which can come back out of a CSV export
looking different (extra ":00" hours component, a decimal fraction, etc.)
and fail to match TIME_RE below. If rows come back empty on a real file,
check the CSV's raw text first — the fix is usually to set that column's
format to Plain Text/Number in the spreadsheet before pasting.
"""

import csv
import re

from db import parse_time_to_seconds

TIME_RE = re.compile(r"^\d{1,2}:\d{2}(?:\.\d{1,2})?$")
GRADE_RE = re.compile(r"^(6|7|8|9|10|11|12)$")
PLACE_RE = re.compile(r"^\d{1,4}(?:st|nd|rd|th)?\.?$")
# e.g. "5,000 Meters Boys Varsity", "3 Miles Girls Junior Varsity"
RACE_HEADER_RE = re.compile(r"^[\d,.]+\s*(?:Meters?|Miles?|K|km)\s+(.+)$", re.IGNORECASE)


def _gender_from_header_phrase(phrase):
    if re.match(r"^(Boys|Men)\b", phrase, re.IGNORECASE):
        return "M"
    if re.match(r"^(Girls|Women)\b", phrase, re.IGNORECASE):
        return "F"
    return None


def _parse_row(raw_fields):
    fields = [f.strip() for f in raw_fields if f and f.strip()]
    if len(fields) < 3:
        return None

    time_idx = next((i for i, f in enumerate(fields) if TIME_RE.match(f)), None)
    if time_idx is None:
        return None
    time_seconds = parse_time_to_seconds(fields[time_idx])
    if not time_seconds:
        return None
    remaining = fields[:time_idx] + fields[time_idx + 1 :]

    place_idx = next((i for i, f in enumerate(remaining) if PLACE_RE.match(f)), None)
    if place_idx is None:
        return None
    place = int(re.sub(r"\D", "", remaining[place_idx]))
    remaining.pop(place_idx)

    grade_idx = next((i for i, f in enumerate(remaining) if GRADE_RE.match(f)), None)
    grade = int(remaining.pop(grade_idx)) if grade_idx is not None else None

    if len(remaining) < 2:
        return None
    name, *school_parts = remaining
    school = " ".join(school_parts)
    if not name or not school:
        return None

    return {"place": place, "name": name, "school": school, "grade": grade, "time_seconds": time_seconds}


def parse_race_blocks(csv_path, fallback_gender=None, fallback_heat_label=None):
    """Returns a list of {gender, heat_label, rows: [...]} dicts, one per
    race found in the file."""
    blocks = []
    current = None
    used_fallback = False

    with open(csv_path, newline="", encoding="utf-8-sig") as f:
        for raw_row in csv.reader(f):
            joined = " ".join(c.strip() for c in raw_row if c.strip())
            header_match = RACE_HEADER_RE.match(joined)
            if header_match:
                phrase = header_match.group(1).strip()
                gender = _gender_from_header_phrase(phrase)
                if gender:
                    current = {"gender": gender, "heat_label": phrase, "rows": []}
                    blocks.append(current)
                    continue

            row = _parse_row(raw_row)
            if not row:
                continue

            if current is None and fallback_gender and not used_fallback:
                current = {"gender": fallback_gender, "heat_label": fallback_heat_label or "Unlabeled", "rows": []}
                blocks.append(current)
                used_fallback = True
            if current is not None:
                current["rows"].append(row)

    return [b for b in blocks if b["rows"]]
