"""XC Sabermetrics analytics engine.

Reads the unified ``XC_Sabermetrics_Compilation`` XML, models each runner's
5K time as a normal distribution derived from their season-average (mu) and
25th-percentile (sigma) markers, and supports:

- ``build_runner_table``       : parse the master XML into a DataFrame
- ``generate_pace_sheet``      : course-adjusted target splits for one runner
- ``simulate_meet``            : Monte Carlo head-to-head team simulator
- ``reconstruct_team_from_narrative`` : build real rosters from the
                                    Historical_Team_Depth_Development text
"""

from __future__ import annotations

import re
import sqlite3
import xml.etree.ElementTree as ET

import numpy as np
import pandas as pd

MASTER_XML_DEFAULT = "../data/xc-sabermetrics-compilation.xml"

FIVE_K_M = 5000.0
MILE_M = 1609.344
P25_Z = 0.6745
INCOMPLETE_SCORE = 999.0

_NAME_FILLERS = {
    "at", "is", "the", "a", "an", "to", "and", "of", "for", "with",
    "runner", "runners", "leader", "clear", "front", "pack", "from", "her", "his",
    "actual", "avg", "average", "state", "season", "spread", "gap",
    "minute", "minutes", "day", "meet", "drop", "off", "their",
}


def parse_time(value) -> float:
    """Convert 'MM:SS.ff' (or decimal minutes like '15.7') to seconds."""
    if value is None:
        return float("nan")
    s = str(value).strip()
    if not s:
        return float("nan")
    if ":" in s:
        total = 0.0
        for part in s.split(":"):
            total = total * 60 + float(part)
        return total
    return float(s) * 60.0


def fmt_time(seconds: float) -> str:
    """Format seconds as 'MM:SS.ff' (or 'MM:SS' when whole)."""
    if seconds != seconds:
        return ""
    minutes, rem = divmod(round(float(seconds), 2), 60)
    if abs(rem - round(rem)) < 1e-9:
        return f"{int(minutes)}:{int(round(rem)):02d}"
    return f"{int(minutes)}:{rem:05.2f}"


def build_runner_table(xml_path: str = MASTER_XML_DEFAULT) -> pd.DataFrame:
    """Parse the master XML into a DataFrame of runner model parameters."""
    root = ET.parse(xml_path).getroot()
    rows = []
    for runner in root.findall("Runner_Profiles/Runner"):
        rows.append(
            {
                "name": runner.get("name"),
                "school": runner.get("school"),
                "gender": runner.get("gender"),
                "seas_best_raw": runner.findtext("SeasBest"),
                "seas_ave_raw": runner.findtext("SeasAve"),
                "seas_25pct_raw": runner.findtext("Seas25Pct"),
                "consistency_profile": runner.findtext("Consistency_Profile"),
            }
        )
    df = pd.DataFrame(rows)
    for col, raw in [
        ("seas_best_s", "seas_best_raw"),
        ("seas_ave_s", "seas_ave_raw"),
        ("seas_25pct_s", "seas_25pct_raw"),
    ]:
        df[col] = df[raw].apply(parse_time)
    df["has_full_params"] = df[["seas_ave_s", "seas_25pct_s"]].notna().all(axis=1)
    d = (df["seas_ave_s"] - df["seas_25pct_s"]) / P25_Z
    df["sigma_s_derived"] = d.where((d >= 0) & df["has_full_params"])
    df["sigma_s"] = df["sigma_s_derived"]
    return df


def fit_sigma_model(df: pd.DataFrame) -> dict:
    """Regress sigma vs mean time so runner profiles without a 25pct marker
    (e.g. chart-reconstructed rosters) get an empirically grounded spread."""
    full = df[df["sigma_s_derived"].notna()].dropna(subset=["seas_ave_s"])
    xs = full["seas_ave_s"].to_numpy()
    ys = full["sigma_s_derived"].to_numpy()
    slope, intercept = np.polyfit(xs, ys, 1)
    return {"slope": float(slope), "intercept": float(intercept), "n": int(len(xs))}


def sigma_from_model(mu_s: float, model: dict, min_sigma: float = 8.0) -> float:
    return max(min_sigma, model["intercept"] + model["slope"] * mu_s)


def reconstruct_team_from_narrative(
    team_name: str, text: str, season: int, sigma_model: dict
) -> list[dict]:
    """Extract per-runner season averages from a HistoricalProfile narrative.

    Handles two chart-derived phrasings found in the data:
      - explicit runners:   "Luke Grundvig 14:59, ... Ethan Kelley 16:00"
      - compressed packs:   "a 6-runner pack from Jack Myers (15:45 avg) to
                            Antonio Florcruz (15:54 avg)"
    Runners without a 25th-percentile marker get sigma from the empirical
    mu->sigma regression fit on the full Runner_Profiles table.
    """
    text_clean = re.sub(r"\s+", " ", text)

    pack = re.compile(
        r"(?P<count>\d+)[\s-]runner pack\s+from\s+"
        r"(?P<n1>[A-Z][\w'.-]+(?:\s+[A-Z][\w'.-]+)?)\s*\(?\s*"
        r"(?P<t1>\d+:\d{2}(?:\.\d+)?)\s*(?:avg|average)?\s*\)?\s*to\s+"
        r"(?P<n2>[A-Z][\w'.-]+(?:\s+[A-Z][\w'.-]+)?)\s*\(?\s*"
        r"(?P<t2>\d+:\d{2}(?:\.\d+)?)\s*(?:avg|average)?\s*\)?",
        re.IGNORECASE,
    )
    named = re.compile(
        r"([A-Z][\w'.-]+(?:\s+[A-Z][\w'.-]+)?)\s+(\d+:\d{2}(?:\.\d+)?)\b",
        re.IGNORECASE,
    )
    at = re.compile(
        r"([A-Z][\w'.-]+(?:\s+[A-Z][\w'.-]+)?)\s+"
        r"(?:is the clear leader\s+at|at)\s+(\d+:\d{2}(?:\.\d+)?)\b",
        re.IGNORECASE,
    )

    runners: dict[str, dict] = {}

    at_m = at.search(text_clean)
    if at_m:
        name, t = at_m.group(1), parse_time(at_m.group(2))
        runners[name.upper()] = {"name": name, "mu_s": t}

    pack_m = pack.search(text_clean)
    if pack_m:
        count = int(pack_m.group("count"))
        t1, t2 = parse_time(pack_m.group("t1")), parse_time(pack_m.group("t2"))
        n1, n2 = pack_m.group("n1"), pack_m.group("n2")
        pack_times = np.linspace(t1, t2, count)
        middle_names = [f"{team_name} R{i+2}" for i in range(count - 2)]
        pack_names = [n1, *middle_names, n2]
        for i, (nm, tm) in enumerate(zip(pack_names, pack_times)):
            key = nm.upper()
            if key not in runners:
                runners[key] = {"name": nm, "mu_s": float(tm)}

    for m in named.finditer(text_clean):
        nm = m.group(1)
        key = nm.upper()
        if key in runners:
            continue
        if nm.split()[-1].lower() in _NAME_FILLERS:
            continue
        runners[key] = {"name": nm, "mu_s": parse_time(m.group(2))}

    team = []
    for r in sorted(runners.values(), key=lambda x: x["mu_s"]):
        r = dict(r)
        r["name"] = r["name"]
        r["school"] = team_name
        r["season"] = season
        r["mu_s"] = float(r["mu_s"])
        r["sigma_s"] = sigma_from_model(r["mu_s"], sigma_model)
        r["seas_best_s"] = float("nan")
        team.append(r)
    return team


def runner_params(runner: dict) -> dict:
    """Normalize a runner record so model keys ('mu_s', 'sigma_s') are present.

    Accepts either a reconstructed-team dict (already has 'mu_s'/'sigma_s') or
    a row from ``build_runner_table`` ('seas_ave_s', 'sigma_s'/'sigma_s_derived').
    """
    r = dict(runner)
    r.setdefault("mu_s", r.get("seas_ave_s"))
    r.setdefault("sigma_s", r.get("sigma_s", r.get("sigma_s_derived")))
    return r


def generate_pace_sheet(runner: dict, course_correction_seconds: float = 0.0) -> dict:
    """Return target 5K splits for a runner on any course.

    Standard XC pacing splits the race proportionally (even effort):
    Mile 1 = the 32.2% mark, Mile 2 = 64.4%, 5K finish = 100%. The spec-level
    33% / 66% markers approximate those and are reported alongside.
    """
    runner = runner_params(runner)
    base = float(runner["mu_s"])
    sigma = float(runner.get("sigma_s") or 0.0)
    total = base + course_correction_seconds

    splits = {
        "Mile 1 (33% of race)": 0.33 * total,
        "Mile 2 (66% of race)": 0.66 * total,
        "5K finish": total,
    }
    rows = [
        {
            "split": label,
            "elapsed": fmt_time(t),
            "pace_per_mile": fmt_time(t * MILE_M / FIVE_K_M),
        }
        for label, t in splits.items()
    ]

    sheet = {
        "name": runner["name"],
        "school": runner.get("school", ""),
        "season": runner.get("season", ""),
        "base_5k": fmt_time(base),
        "course_correction": f"{course_correction_seconds:+.0f}s",
        "expected_range": (
            f"{fmt_time(base - sigma)} to {fmt_time(base + sigma)}"
            if sigma
            else "n/a"
        ),
        "splits": rows,
    }
    return sheet


def _team_params(team: list[dict], keep_max=7):
    mu = np.array([float(r["mu_s"]) for r in team[:keep_max]])
    sig = np.array([float(r.get("sigma_s", 0.0)) for r in team[:keep_max]])
    if sig.size == 0:
        sig = np.zeros_like(mu) + 8.0
    return mu, sig


def build_team(
    rows: list[tuple],
    school_name: str,
    season_year: int,
    min_results: int = 2,
    default_sigma: float = 12.0,
    sigma_model: dict | None = None,
) -> dict[str, object]:
    """Build a team roster from result rows, sabermetrics-style.

    ``rows`` are ``(name, time_seconds, course_id, course_correction)``
    tuples, already course-normalized externally (see the SQL in
    ``build_team_from_db`` / ``head_to_head_report``). Per athlete:

      mu    = season mean of normalized 5K seconds
      sigma = (mu - 25th percentile) / 0.674

    Athletes with fewer than ``min_results`` races can't have a reliable
    25th percentile, so they fall back to the profile-fit ``sigma_model``
    (``sigma_from_model``) when one is given, else ``default_sigma``. They are
    flagged as low-sample instead of being dropped, so partial rosters still
    score while their uncertainty is honest.
    """
    by_athlete: dict[str, list[float]] = {}
    for name, time_s, _course, corr in rows:
        by_athlete.setdefault(name, []).append(float(time_s) + float(corr))

    roster = []
    for name, times in sorted(by_athlete.items()):
        mu = float(np.mean(times))
        p25 = float(np.percentile(times, 25))
        n_res = len(times)
        if n_res >= min_results and p25 < mu:
            sigma = (mu - p25) / P25_Z
        elif sigma_model is not None:
            sigma = sigma_from_model(mu, sigma_model)
        else:
            sigma = default_sigma
        roster.append(
            {
                "name": name,
                "school": school_name,
                "season": season_year,
                "mu_s": mu,
                "sigma_s": float(sigma),
                "n_results": n_res,
            }
        )
    if not roster:
        return {"roster": [], "warn": f"no results for {school_name} in {season_year}"}
    return {"roster": roster, "warn": None}


def build_team_from_db(
    db_path: str,
    school_name: str,
    season_year: int,
    gender: str = "M",
    min_results: int = 2,
    default_sigma: float = 12.0,
    sigma_model: dict | None = None,
) -> dict[str, object]:
    """Build a team roster from a local xcreport SQLite DB file.

    Every result is first course-normalized onto the Sun Willows reference
    (``normalized = time + course_correction``, matching the schema's
    convention that a positive correction means the course runs fast and is
    subtracted from the rating), then handed to ``build_team``.
    """
    con = sqlite3.connect(db_path)
    try:
        rows = _result_rows(con, school_name, season_year, gender)
    finally:
        con.close()
    if rows is None:
        return {"roster": [], "warn": f"no {gender} results for {school_name} in {season_year}"}
    return build_team(rows, school_name, season_year, min_results, default_sigma, sigma_model)


def _result_rows(con, school_name: str, season_year: int, gender: str):
    cur = con.execute(
        """
        SELECT a.name, res.time_seconds, m.course_id,
               COALESCE(cc.correction_seconds, 0.0) AS corr
        FROM results res
        JOIN athletes   a  ON a.id = res.athlete_id
        JOIN meets      m  ON m.id = res.meet_id
        JOIN schools    s  ON s.id = res.school_id
        LEFT JOIN course_corrections cc
               ON cc.course_id = m.course_id AND cc.season_year = m.season_year
        WHERE s.name = ? AND m.season_year = ? AND res.gender = ?
        ORDER BY a.name, res.time_seconds
        """,
        (school_name, season_year, gender),
    )
    return cur.fetchall()


def simulate_meet(
    team_a_runners: list[dict],
    team_b_runners: list[dict],
    num_simulations: int = 10000,
    course_correction_seconds: float = 0.0,
    seed: int | None = None,
    scoring_top_n: int = 5,
    correction_a: float | None = None,
    correction_b: float | None = None,
) -> dict:
    """Monte Carlo head-to-head between two teams.

    Per simulation every runner draws ``N(mu + correction, sigma^2)``, the
    combined field is ranked by time, and each team's score is the sum of
    overall places of its top ``scoring_top_n`` finishers (6th/7th displace,
    runners 8+ are ignored per the spec).

    ``course_correction_seconds`` applies to both teams (a shared course
    condition, e.g. +30s for mud). ``correction_a``/``correction_b`` override
    it per team — the meaningful cross-year/course comparison, since a shared
    correction cancels out of a head-to-head ordering. Corrections are
    relative to the reference course (positive = slow/advantage taken away),
    matching the ``course_corrections`` table's convention.
    """
    corr_a = course_correction_seconds if correction_a is None else correction_a
    corr_b = course_correction_seconds if correction_b is None else correction_b
    mu_a, sig_a = _team_params(team_a_runners)
    mu_b, sig_b = _team_params(team_b_runners)
    n_sims = int(num_simulations)
    rng = np.random.default_rng(seed)

    times_a = mu_a + corr_a + sig_a * rng.standard_normal((n_sims, mu_a.size))
    times_b = mu_b + corr_b + sig_b * rng.standard_normal((n_sims, mu_b.size))
    all_times = np.hstack([times_a, times_b])
    places = np.argsort(np.argsort(all_times, axis=1), axis=1) + 1
    places_a, places_b = places[:, : mu_a.size], places[:, mu_a.size :]

    score_a = np.sort(places_a, axis=1)[:, :scoring_top_n].sum(axis=1)
    score_b = np.sort(places_b, axis=1)[:, :scoring_top_n].sum(axis=1)
    if mu_a.size < scoring_top_n:
        score_a = np.full(n_sims, INCOMPLETE_SCORE)
    if mu_b.size < scoring_top_n:
        score_b = np.full(n_sims, INCOMPLETE_SCORE)

    wins_a = int((score_a < score_b).sum())
    ties = int((score_a == score_b).sum())
    wins_b = n_sims - wins_a - ties

    return {
        "team_a_name": team_a_runners[0].get("school") or "Team A" if team_a_runners else "Team A",
        "team_b_name": team_b_runners[0].get("school") or "Team B" if team_b_runners else "Team B",
        "num_simulations": n_sims,
        "course_correction_seconds": course_correction_seconds,
        "correction_a": corr_a,
        "correction_b": corr_b,
        "score_a": score_a,
        "score_b": score_b,
        "mean_score_a": float(score_a.mean()),
        "mean_score_b": float(score_b.mean()),
        "sd_score_a": float(score_a.std(ddof=1)),
        "sd_score_b": float(score_b.std(ddof=1)),
        "mean_margin": float((score_a - score_b).mean()),
        "sd_margin": float((score_a - score_b).std(ddof=1)),
        "wins_a": wins_a,
        "wins_b": wins_b,
        "ties": ties,
        "p_a": wins_a / n_sims,
        "p_b": wins_b / n_sims,
        "p_tie": ties / n_sims,
    }