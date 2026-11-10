"""Shared ingestion scope for the Python CSV importer.

The rules live in data/race-filters.json and are also read by
scraper/src/raceFilters.ts, so the saved-HTML/live scraper paths and the CSV
path apply the same policy.

Default policy:
  - only races that normalize to 5,000 m (5,000 Meters or 3.1 Miles)
  - no middle-school races
  - no club/open/community/exhibition/college/relay/etc. races

There is deliberately no row-level grade filter: an 8th grader running for a
high-school team in a high-school race is still part of that race.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

_RULES_PATH = Path(__file__).resolve().parent.parent / "data" / "race-filters.json"


def _load_rules():
    with _RULES_PATH.open(encoding="utf-8") as fh:
        return json.load(fh)


RULES = _load_rules()

MIDDLE_SCHOOL_LABEL_RES = [re.compile(p, re.IGNORECASE) for p in RULES["middleSchoolLabelPatterns"]]
EXCLUDED_RACE_LABEL_RES = [re.compile(p, re.IGNORECASE) for p in RULES["excludedRaceLabelPatterns"]]
STANDARD_DISTANCE_METERS = int(RULES["standardDistanceMeters"])


def is_middle_school_race(label: str) -> bool:
    return any(r.search(label or "") for r in MIDDLE_SCHOOL_LABEL_RES)


def is_excluded_race_label(label: str) -> bool:
    return any(r.search(label or "") for r in EXCLUDED_RACE_LABEL_RES)


def evaluate_race(
    heat_label: str,
    distance_meters,
    *,
    include_middle_school: bool = False,
    include_club: bool = False,
    include_non_5k: bool = False,
    fallback_distance=None,
):
    """Returns {'keep': bool, 'reason': str | None, 'distance_meters': int | None}."""
    label = (heat_label or "").strip()
    distance = distance_meters if distance_meters is not None else fallback_distance

    if is_middle_school_race(label):
        if include_middle_school:
            return {"keep": True, "reason": None, "distance_meters": distance}
        return {"keep": False, "reason": "middle-school", "distance_meters": distance}

    if not include_club and is_excluded_race_label(label):
        return {"keep": False, "reason": "non-high-school-label", "distance_meters": distance}

    if not include_non_5k:
        if distance is None:
            return {"keep": False, "reason": "unknown-distance", "distance_meters": distance}
        if int(distance) != STANDARD_DISTANCE_METERS:
            return {"keep": False, "reason": "non-5k", "distance_meters": distance}

    return {"keep": True, "reason": None, "distance_meters": distance}


def describe_skip_reason(reason) -> str:
    return {
        "middle-school": "middle-school race",
        "non-high-school-label": "club/open/community/exhibition/non-high-school label",
        "non-5k": "non-5,000 m distance",
        "unknown-distance": "unknown race distance",
    }.get(reason, "out of scope")


def format_distance(distance_meters) -> str:
    return "unknown" if distance_meters is None else f"{distance_meters} m"
