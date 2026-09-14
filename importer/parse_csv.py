"""
importer/parse_csv.py — parses a spreadsheet-exported CSV of Athletic.net
results into race blocks (gender + heat label + rows), mirroring
splitIntoRaceBlocks/parseRow in scraper/src/parsePastedResults.ts.

Expected source: paste the visible results text from an Athletic.net
results page into a spreadsheet app (Excel/Numbers/Sheets) — pasting
splits it into columns reliably, since the source is tab-delimited — then
export as CSV. A "/results/all"-style page dumps every race in the meet
as one sheet, with each race's own header row (e.g. "5,000 Meters Boys
Varsity", "5,000 Meters 1B Boys", "5,000 Meters 1B/2B Girls") and
"Official Team Scores"/team-total rows mixed in above its individual
results; this splits on those header rows the same way the TypeScript
paste importer does. Verified against a real WIAA State Championships
export (2025): 12 classification-prefixed races parse correctly.
A "/results/all" export also groups each gendered half under a section
divider ("Mens Results"/"Womens Results"); the race headers under it carry
no gender of their own ("5,000 Meters Varsity"), and the divider's gender
is applied to them.

## Enriched sheet (Google Sheets) format

The recommended workflow (see importer/README.md) keeps the three
Athletic.net IDs that the raw *display-text* paste drops. In a Google
Sheet, add three columns at the far right and extract the IDs straight
from the HYPERLINK() formulas that survive the paste, e.g.:

    athlete_id:  =IFERROR(REGEXEXTRACT(FORMULATEXT(<name cell>), "/athlete/(\\d+)/"), "")
    result_id:   =IFERROR(REGEXEXTRACT(FORMULATEXT(<time cell>), "/result/([^/]+)/"), "")
    school_id:   =IFERROR(REGEXEXTRACT(FORMULATEXT(<school cell>), "/team/(\\d+)/"), "")

Then copy the three formula columns → Paste special → Values only, and
export the sheet as CSV. The exported CSV then has one header row here:

    meet_name,meet_date,course_id,,,,,athlete_id,result_id,school_id
    2025 WIAA State XC Championships,"Sat, Nov 8, 2025",1,,,,,,,

followed by a blank separator row, then the race blocks. meet_date is in
whatever human-readable format the sheet's cell held; it's parsed to ISO
(YYYY-MM-DD) here. course_id is the existing `courses` table row's id
(leave blank to fall back to --course, or let upsert_course find/create).

Result-row columns:
    place, grade, name, (empty), time, (empty), school,
    athlete_id, result_id, school_id

Athlete and school IDs enable ID-based dedup (like the live scraper)
instead of the old name-only matching; result_id is stored on the results
row for a link back to the Athletic.net result URL.

Scored races also carry an "Official Team Scores" summary above their
individual results ("1,Pope John Paul II,33" = team place, team, points).
Those parse into each block's team_scores list and are stored to the
team_scores table by import_csv.py — the authoritative score, vs. a
client-side recompute from a partial finisher list.

## Fallback (plain display-text paste, no ID columns)

Without the enriched columns (or before this update), the same parser
works on a plain paste of display text only, where athletes are matched
by name (the old accepted gap). See RACE_HEADER_RE and _parse_row below.

KNOWN RISK, not yet hit on a real file: spreadsheet apps sometimes
auto-reformat text that looks like a time (e.g. "15:25.85") into an
actual time/duration value, which can come back out of a CSV export
looking different (extra ":00" hours component, a decimal fraction, etc.)
and fail to match TIME_RE below. If rows come back empty on a real file,
check the CSV's raw text first — the fix is usually to set that column's
format to Plain Text/Number in the spreadsheet before pasting.
"""

import csv
import datetime as _dt
import re
import warnings

from db import parse_time_to_seconds

TIME_RE = re.compile(r"^\d{1,2}:\d{2}(?:\.\d{1,2})?$")
GRADE_RE = re.compile(r"^(6|7|8|9|10|11|12)$")
PLACE_RE = re.compile(r"^\d{1,4}(?:st|nd|rd|th)?\.?$")
# e.g. "5,000 Meters Boys Varsity", "3 Miles Girls Junior Varsity"
RACE_HEADER_RE = re.compile(r"^[\d,.]+\s*(?:Meters?|Miles?|K|km)\s+(.+)$", re.IGNORECASE)

# Values seen for the enriched columns. athlete/school IDs are integers;
# result IDs are the base64-ish strings in /result/<id>/.
ATHLETE_ID_RE = re.compile(r"^\d{4,}$")
SCHOOL_ID_RE = re.compile(r"^\d{1,6}$")
RESULT_ID_RE = re.compile(r"^[A-Za-z0-9]{10,}$")

# Column layout of an enriched result row:
#   place, grade, name, (empty), time, (empty), school, athlete_id, result_id, school_id
# The 3 trailing cells (indexes 7, 8, 9) are the ID columns.
ID_COL_ATHLETE, ID_COL_RESULT, ID_COL_SCHOOL = 7, 8, 9

# Column (index) positions for the optional meet-level metadata rows at the
# top of an enriched CSV. meet_url is optional — when present it seeds the
# Athletic.net meet ID for dedup, exactly like --url on the CLI.
MEET_META_COLS = {"meet_name": 0, "meet_date": 1, "course_id": 2, "meet_url": 3}


def _is_meta_row(raw_row):
    """True if this row carries the meet-level metadata header/value pair."""
    return len(raw_row) > 0 and str(raw_row[0]).strip() in MEET_META_COLS


def parse_meet_meta(csv_path):
    """Reads the meet metadata header+value rows at the top of an enriched
    CSV. Returns a dict (keys may be absent) or {} if the file isn't in the
    enriched format.

    Layout: a header row whose first cell is "meet_name" (the other cells are
    the spreadsheet export's column headers), followed by one value row with
    the meet's actual metadata in the matching columns:
        meet_name,meet_date,course_id,meet_url,...
        <name>,"Sat, Nov 8, 2025",1,https://www.athletic.net/CrossCountry/meet/265668,...
    """
    meta = {}
    try:
        with open(csv_path, newline="", encoding="utf-8-sig") as f:
            reader = csv.reader(f)
            header = next((r for r in reader if any(c.strip() for c in r)), None)
            if not header or str(header[0]).strip() != "meet_name":
                return meta
            cols = {name: i for i, name in enumerate(header) if name.strip() in MEET_META_COLS}
            for raw_row in reader:
                value = next((raw_row[i].strip() for i in cols.values() if i < len(raw_row) and raw_row[i].strip()), None)
                if value is None:
                    continue  # blank separator row
                for name, i in cols.items():
                    if i < len(raw_row) and raw_row[i].strip():
                        meta[name] = raw_row[i].strip()
                break  # the first non-blank row after the header is the value row
    except FileNotFoundError:
        pass
    return meta


# WIAA classifications that appear in race headers, as per-class tokens or
# a combined pair (state combines 1B+2B into one girls field): "1B", "4A",
# "1B/2B". Matches a single group like "2A" or a combined pair like "1B/2B".
CLASSIFICATION_RE = re.compile(r"^\d[AB](?:/\d[AB])?$")


def _classification_from_header_phrase(phrase):
    """Returns the WIAA classification from a race-header phrase, or None.

    Classification-prefixed headers ("5,000 Meters 1B Boys",
    "1B/2B Girls") carry the division as a token before the gender word;
    plain invitational headers ("Boys Varsity", "Junior Varsity") have no
    classification. Returns None for those (classification stays NULL —
    talent-seeded heats at invitationals aren't classification-scored).
    """
    tokens = re.split(r"[^A-Za-z0-9/]+", phrase)
    for t in tokens:
        if CLASSIFICATION_RE.match(t):
            return t
    return None


def _gender_from_header_phrase(phrase):
    # Real race headers don't always START with the gender — state/district
    # races prefix it with a classification, e.g. "5,000 Meters 1B Boys",
    # "5,000 Meters 1B/2B Girls". Scan for a gender token anywhere (the
    # classification digit/letter groups never contain one). "2.1 Miles
    # Unified Exhibition - Coed" has no gender token and returns None.
    tokens = re.split(r"[^A-Za-z]+", phrase)
    for t in tokens:
        if re.match(r"^(Boys|Men)$", t, re.IGNORECASE):
            return "M"
        if re.match(r"^(Girls|Women)$", t, re.IGNORECASE):
            return "F"
    return None


def _gender_from_section_header(joined):
    """Returns M/F for an Athletic.net gender-section divider like
    "Mens Results"/"Womens Results" — the /results/all export groups each
    gendered half of a meet under one, and the race headers that follow
    ("5,000 Meters Varsity") carry no Boys/Girls token of their own.
    Accepts the possessive/apostrophe variants and Boys/Girls too
    ("Men's", "Women's", "Boys", "Girls"). Returns None for anything else.
    """
    s = (joined or "").strip().lower().replace("’", "'")
    if not re.fullmatch(r"(?:men(?:'s|s)?|women(?:'s|s)?|boy(?:'s|s)?|girl(?:'s|s)?)\s+results", s):
        return None
    return "M" if s.startswith(("men", "boy")) else "F"


# A header's leading distance token, e.g. the "5,000 Meters" in
# "5,000 Meters 1B Boys" or the "3 Miles" in "3 Miles Girls Junior Varsity".
# Unit words can be Meters/Meters, Miles/Mile, K or km (e.g. "5k Frosh/Soph").
DISTANCE_RE = re.compile(r"^\s*([\d,]+(?:\.[\d]+)?)\s*(Meters?|Miles?|K|KM)\b", re.IGNORECASE)

# Feet-to-meters used by Athletic.net when converting mile courses (matches
# their canonical meters for the courses in the 2025 data: 2.1->3379, 2.5->4023,
# 3.0->4828, 3.1->5000).
_METERS_PER_MILE = 1609.344


def _distance_meters_from_header(raw):
    """Returns the race's course length in meters parsed from the header's
    leading distance token, or None. "5,000 Meters" -> 5000; "3 Miles" ->
    4828; "3.1 Miles" -> 5000 (Athletic.net reports a 5K course as 3.1 miles
    / 5000 m rather than 4989); "2.5 Miles" -> 4023; "2.1 Miles" -> 3379.
    Standard races for ranking/ratings are 5000 m (or 3.1 mi, the same
    course); 4828 m are 3-mile courses that need course corrections before
    their times are comparable."""
    m = DISTANCE_RE.match(raw)
    if not m:
        return None
    n = float(m.group(1).replace(",", ""))
    unit = m.group(2).lower()
    if unit.startswith("meter"):
        return round(n)
    if unit in ("k", "km"):
        return round(n * 1000)
    meters = n * _METERS_PER_MILE
    # Athletic.net treats 3.1 miles as the 5000 m standard; anything within
    # a rounding error of 5000 is the 5K (not a 3-mile nonstandard course).
    if abs(meters - 5000) < 12:
        return 5000
    return int(meters)  # truncate — matches Athletic.net's canonical m (e.g. 2.1->3379, 2.5->4023, 3.0->4828)


def _extract_ids(raw_fields):
    """Pulls athlete_id / result_id / school_id from the trailing ID columns
    of an enriched result row (indexes 7/8/9). Returns a dict with None for
    any column that isn't present / doesn't look like an ID, so callers can
    fall back to name-only matching."""
    def _cell(i):
        if i < len(raw_fields):
            return raw_fields[i].strip()
        return ""

    athlete = _cell(ID_COL_ATHLETE)
    result = _cell(ID_COL_RESULT)
    school = _cell(ID_COL_SCHOOL)

    return {
        "athlete_id": athlete if ATHLETE_ID_RE.match(athlete) else None,
        "result_id": result if RESULT_ID_RE.match(result) else None,
        "school_id": school if SCHOOL_ID_RE.match(school) else None,
    }


def _parse_row(raw_fields):
    ids = _extract_ids(raw_fields)
    # Drop the (now-consumed) trailing ID columns before content matching, so
    # they don't get mistaken for school-name words in a fallback parse.
    if any(v is not None for v in ids.values()):
        raw_fields = raw_fields[:ID_COL_ATHLETE]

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

    return {
        "place": place,
        "name": name,
        "school": school,
        "grade": grade,
        "time_seconds": time_seconds,
        "athlete_id": ids["athlete_id"],
        "result_id": ids["result_id"],
        "school_id": ids["school_id"],
    }


# The "Official Team Scores" summary each scored race carries above its
# results ("1,Pope John Paul II,33" = team place, team, point total). These
# rows have no time/grade, so _parse_row skips them; this parses them into
# block-level team_scores and is only consulted while inside a team-scores
# section (see parse_race_blocks).
def _parse_team_score(raw_fields):
    fields = [f.strip() for f in raw_fields if f and f.strip()]
    if len(fields) < 3:
        return None
    # A real result row always has a time — never treat one as a team score.
    if any(TIME_RE.match(f) for f in fields):
        return None
    if not PLACE_RE.match(fields[0]):
        return None
    place = int(re.sub(r"\D", "", fields[0]))
    score_field = fields[-1]
    if not score_field.isdigit():
        return None
    school = " ".join(fields[1:-1])
    if not school:
        return None
    return {"place": place, "school": school, "score": int(score_field)}


def parse_race_blocks(csv_path, fallback_gender=None, fallback_heat_label=None):
    """Returns a list of {gender, heat_label, rows: [...], team_scores: [...]}
    dicts, one per race found in the file. team_scores is the official
    "Official Team Scores" summary Athletic.net publishes above a scored
    race's results (absent for races with no team scoring)."""
    blocks = []
    current = None
    used_fallback = False
    in_team_scores = False
    section_gender = None

    with open(csv_path, newline="", encoding="utf-8-sig") as f:
        for raw_row in csv.reader(f):
            if _is_meta_row(raw_row):
                continue  # meet_name/meet_date/course_id header+value rows
            joined = " ".join(c.strip() for c in raw_row if c.strip())
            section = _gender_from_section_header(joined)
            if section:
                # Athletic.net section divider between the gendered halves of a
                # meet export. Sets the gender for the bare race headers that
                # follow (they have no Boys/Girls token of their own).
                section_gender = section
                current = None
                used_fallback = False
                in_team_scores = False
                continue
            if joined.lower().startswith("official team scores"):
                # The Athletic.net "Official Team Scores" section for the
                # CURRENT race — its rows (place, team, score) parse into
                # team_scores once the block is built.
                if current is not None:
                    in_team_scores = True
                continue
            header_match = RACE_HEADER_RE.match(joined)
            if header_match:
                in_team_scores = False
                phrase = header_match.group(1).strip()
                gender = _gender_from_header_phrase(phrase) or section_gender
                if gender:
                    current = {
                        "gender": gender,
                        "heat_label": phrase,
                        "classification": _classification_from_header_phrase(phrase),
                        "distance_meters": _distance_meters_from_header(joined),
                        "rows": [],
                        "team_scores": [],
                    }
                    blocks.append(current)
                    continue
                # A real race header but no Boys/Girls/Men/Women token — and
                # no gendered section divider above it — e.g. "2.1 Miles
                # Unified Exhibition - Coed". Can't assign the required M/F
                # gender, so it's skipped. Warn so it isn't silently dropped,
                # and don't reset `current` (rows after it still belong to the
                # previous gender-specific race).
                warnings.warn(
                    f"No gender recognized in race header ({joined!r}) — race skipped. "
                    f"Pass --gender/--heat-label only if the WHOLE file is one race.",
                    RuntimeWarning,
                )
                continue

            if in_team_scores:
                team_score = _parse_team_score(raw_row)
                if team_score is not None:
                    if "team_scores" not in current:
                        current["team_scores"] = []
                    current["team_scores"].append(team_score)
                    continue
                # First non-team-score row ends the summary; fall through so a
                # result row still parses normally.
                in_team_scores = False

            row = _parse_row(raw_row)
            if not row:
                continue

            if current is None and (section_gender or fallback_gender) and not used_fallback:
                current = {
                    "gender": section_gender or fallback_gender,
                    "heat_label": fallback_heat_label or "Unlabeled",
                    "classification": None,
                    "distance_meters": _distance_meters_from_header(joined),
                    "rows": [],
                    "team_scores": [],
                }
                blocks.append(current)
                used_fallback = True
            if current is not None:
                current["rows"].append(row)

    return [b for b in blocks if b["rows"]]
