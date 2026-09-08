"""head_to_head_report.py — read-only head-to-head report against the live DB.

Builds team rosters straight from the results database — the Turso primary
when TURSO_DATABASE_URL / TURSO_AUTH_TOKEN are set (the same env vars
scraper/src/db.ts and importer/db.py use), otherwise the local
data/xcreport.db. Derives every athlete's mu/sigma with the sabermetrics
formula (build_team), runs a Monte Carlo head-to-head, and writes a Markdown
report + PNG into --out/ for the GitHub Actions artifact.

Read-only by construction: every query in this module is a SELECT, and
_query() refuses to execute anything else — so a wiring mistake cannot
mutate production Turso data.

Usage:
    python head_to_head_report.py --team-a Mead --team-b "Lewis and Clark" \
        --gender M --season "" --sims 10000
"""

from __future__ import annotations

import argparse
import os
import sqlite3
import sys
from pathlib import Path

import numpy as np

REPO_ROOT = Path(__file__).resolve().parent.parent
LOCAL_DB_PATH = REPO_ROOT / "data" / "xcreport.db"
OUT_DIR_DEFAULT = Path(__file__).resolve().parent / "output"

from xc_sabermetrics import (
    MASTER_XML_DEFAULT,
    build_runner_table,
    build_team,
    fit_sigma_model,
    fmt_time,
    generate_pace_sheet,
    simulate_meet,
)


def connect():
    url = os.environ.get("TURSO_DATABASE_URL")
    if url:
        import libsql

        return libsql.connect(database=url, auth_token=os.environ.get("TURSO_AUTH_TOKEN"))
    if LOCAL_DB_PATH.exists():
        return sqlite3.connect(str(LOCAL_DB_PATH))
    sys.exit(f"error: no TURSO_DATABASE_URL set and {LOCAL_DB_PATH} missing — nothing to read.")


def _query(conn, sql: str, params=()):
    stmt = sql.lstrip().upper()
    if not stmt.startswith("SELECT"):
        raise RuntimeError(f"read-only guard: refusing to run non-SELECT statement:\n{sql}")
    return conn.execute(sql, params).fetchall()


def resolve_season(conn, gender: str) -> int | None:
    rows = _query(
        conn,
        """
        SELECT m.season_year
        FROM results res JOIN meets m ON m.id = res.meet_id
        WHERE res.gender = ?
        ORDER BY m.season_year DESC LIMIT 1
        """,
        (gender,),
    )
    return rows[0][0] if rows else None


def team_rows(conn, school: str, season: int, gender: str):
    return _query(
        conn,
        """
        SELECT a.name, res.time_seconds, m.course_id,
               COALESCE(cc.correction_seconds, 0.0) AS corr
        FROM results res
        JOIN athletes a ON a.id = res.athlete_id
        JOIN meets    m ON m.id = res.meet_id
        JOIN schools  s ON s.id = res.school_id
        LEFT JOIN course_corrections cc
               ON cc.course_id = m.course_id AND cc.season_year = m.season_year
        WHERE (s.name = ? OR s.slug = ?) AND m.season_year = ? AND res.gender = ?
        ORDER BY a.name, res.time_seconds
        """,
        (school, school, season, gender),
    )


def coverage(conn, season: int, gender: str, min_athletes: int = 5):
    return _query(
        conn,
        """
        SELECT s.name,
               COUNT(DISTINCT a.id) AS athletes,
               COUNT(*) AS results
        FROM results res
        JOIN athletes a ON a.id = res.athlete_id
        JOIN meets    m ON m.id = res.meet_id
        JOIN schools  s ON s.id = res.school_id
        WHERE m.season_year = ? AND res.gender = ?
        GROUP BY s.id
        HAVING athletes >= ?
        ORDER BY results DESC, athletes DESC
        """,
        (season, gender, min_athletes),
    )


def season_overview(conn, season: int, gender: str):
    rows = _query(
        conn,
        """
        SELECT COUNT(*), COUNT(DISTINCT m.id), COUNT(DISTINCT res.athlete_id)
        FROM results res JOIN meets m ON m.id = res.meet_id
        WHERE m.season_year = ? AND res.gender = ?
        """,
        (season, gender),
    )
    return rows[0]


def sigma_model():
    try:
        return fit_sigma_model(build_runner_table())
    except Exception:
        return None


def _roster_block(team: dict) -> str:
    lines = []
    roster = sorted(team["roster"], key=lambda r: r["mu_s"])
    if not roster:
        return f"  no athletes\n"
    for r in roster:
        if r["n_results"] < 2:
            sample = f"1 result (sigma from profile model)"
        else:
            sample = f"{r['n_results']} results"
        lines.append(
            f"  {r['name']:22} mu {fmt_time(r['mu_s'])}  sigma {r['sigma_s']:.1f}s  ({sample})"
        )
    top5 = roster[:5]
    top5_avg = sum(r["mu_s"] for r in top5) / len(top5)
    spread = top5[-1]["mu_s"] - top5[0]["mu_s"]
    lines.append(f"  top-5 avg {fmt_time(top5_avg)}  |  1-to-5 spread {int(spread)}s")
    if len(roster) < 5:
        lines.append(f"  ** INCOMPLETE ** {len(roster)} athletes — cannot score a full top-5.")
    return "\n".join(lines) + "\n"


def _pace_sheet_block(team: dict, label: str) -> str:
    roster = sorted(team["roster"], key=lambda r: r["mu_s"])
    if not roster:
        return ""
    top = roster[0]
    sheet = generate_pace_sheet(top, course_correction_seconds=0.0)
    lines = [
        f"  {sheet['name']} ({label} #1) — base 5K {sheet['base_5k']}  (±1σ {sheet['expected_range']})"
    ]
    for s in sheet["splits"]:
        lines.append(f"    {s['split']:22} elapsed {s['elapsed']:9}  (~{s['pace_per_mile']}/mi)")
    return "\n".join(lines) + "\n"


def build_report(args, conn) -> str:
    gender_pretty = "boys" if args.gender.upper() == "M" else "girls"
    season = int(args.season) if str(args.season).strip() else resolve_season(conn, args.gender)
    if season is None:
        sys.exit(f"error: no {gender_pretty} results in the database at all.")

    n_results, n_meets, n_athletes = season_overview(conn, season, args.gender)
    model = sigma_model()

    teams = {}
    for name in (args.team_a, args.team_b):
        rows = team_rows(conn, name, season, args.gender)
        teams[name] = build_team(rows, name, season, min_results=2, default_sigma=12.0, sigma_model=model)

    sims = int(args.sims)
    res = simulate_meet(teams[args.team_a]["roster"], teams[args.team_b]["roster"],
                        num_simulations=sims, seed=2026)

    out = []
    out.append(f"# Head-to-head: {args.team_a} vs {args.team_b} — {season} {gender_pretty}")
    out.append("")
    out.append(f"- Data source: `{os.environ.get('TURSO_DATABASE_URL', str(LOCAL_DB_PATH))}` (read-only, SELECT-only)")
    out.append(f"- Season coverage: {n_meets} meet{'s' if n_meets != 1 else ''}, "
               f"{n_results} result rows, {n_athletes} athletes ({gender_pretty})")
    out.append(f"- Monte Carlo: {sims} simulations, seed 2026, top-5 scoring (6th/7th displace)")
    out.append(f"- Sigma: athletes with <2 results fall back to the profile model "
               f"(σ = {model['intercept']:.1f} + {model['slope']:.4f}·μ) when the profile "
               f"parse is available" if model else
               f"- Sigma: athletes with <2 results use a flat default (profile model unavailable)")
    out.append("")

    out.append("## Coverage — schools with 5+ athletes this season")
    cov = coverage(conn, season, args.gender)
    if cov:
        out.append("| school | athletes | results |")
        out.append("|---|---|---|")
        for name, athletes, results in cov[:15]:
            out.append(f"| {name} | {athletes} | {results} |")
    else:
        out.append("None found — publish more meet results to seed head-to-h-heads.")
    out.append("")

    for label, name in (("Team A", args.team_a), ("Team B", args.team_b)):
        out.append(f"## {name} roster ({season} {gender_pretty})")
        out.append("")
        out.append(_roster_block(teams[name]))
        if teams[name]["warn"]:
            out.append(f"note: {teams[name]['warn']}")
            out.append("")
    out.append("## Pace sheets (reference course, 0s correction)")
    out.append("")
    out.append(_pace_sheet_block(teams[args.team_a], args.team_a))
    out.append(_pace_sheet_block(teams[args.team_b], args.team_b))

    out.append("## Monte Carlo result")
    out.append("")
    for label, name, mean_key, sd_key, p_key in (
        (args.team_a, args.team_a, "mean_score_a", "sd_score_a", "p_a"),
        (args.team_b, args.team_b, "mean_score_b", "sd_score_b", "p_b"),
    ):
        out.append(
            f"- **{name}**: score {res[mean_key]:.2f} ± {res[sd_key]:.2f}  "
            f"win {res[p_key]*100:.1f}%"
        )
    out.append(f"- tie: {res['p_tie']*100:.1f}%  |  mean margin ({args.team_a}-{args.team_b}) "
               f"{res['mean_margin']:+.2f} pts ± {res['sd_margin']:.2f}")
    out.append("")
    for name in (args.team_a, args.team_b):
        if len(teams[name]["roster"]) < 5:
            out.append(f"> **{name} has fewer than 5 athletes** — it is scored 999 "
                       f"(incomplete) every simulation above; a full comparison needs 5+ athletes.")
    out.append("")
    out.append("_Read-only report: no rows were written to the database._")
    out.append("")
    return "\n".join(out), res


def _plot(res: dict, matchup: str, out_dir: Path) -> None:
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    fig, axes = plt.subplots(1, 3, figsize=(17, 5), constrained_layout=True)
    margin = res["score_a"] - res["score_b"]

    for ax, data, title in (
        (axes[0], res["score_a"], f"{res['team_a_name']} score"),
        (axes[1], res["score_b"], f"{res['team_b_name']} score"),
        (axes[2], margin, f"margin ({res['team_a_name']} - {res['team_b_name']})"),
    ):
        ax.hist(data, bins=30, alpha=0.6, color="#1f77b4")
        ax.axvline(float(np.mean(data)), color="k", ls="--", lw=1.2)
        ax.set_xlabel(title)
        ax.set_ylabel("Frequency")
        ax.set_title(title)

    fig.suptitle(f"{matchup} — {res['num_simulations']} simulations — "
                 f"{res['team_a_name']} {res['p_a']*100:.1f}% / "
                 f"{res['team_b_name']} {res['p_b']*100:.1f}% / tie {res['p_tie']*100:.1f}%")
    out_dir.mkdir(parents=True, exist_ok=True)
    path = out_dir / "head_to_head_distributions.png"
    fig.savefig(path, dpi=150)
    return path


def main() -> None:
    ap = argparse.ArgumentParser(description="Read-only sabermetrics head-to-head report (xcreport).")
    ap.add_argument("--team-a", default="Mead")
    ap.add_argument("--team-b", default="Lewis and Clark")
    ap.add_argument("--gender", default="M", choices=["M", "F"])
    ap.add_argument("--season", default="", help="season year; empty = latest season with data")
    ap.add_argument("--sims", default=10000, type=int)
    ap.add_argument("--out", default=str(OUT_DIR_DEFAULT))
    args = ap.parse_args()

    conn = connect()
    try:
        markdown, res = build_report(args, conn)
    finally:
        conn.close()

    print(markdown)
    out_dir = Path(args.out)
    report_path = out_dir / "head_to_head_report.md"
    out_dir.mkdir(parents=True, exist_ok=True)
    report_path.write_text(markdown)
    png_path = _plot(res, f"{args.team_a} vs {args.team_b}", out_dir)
    print(f"\nwrote {report_path}")
    print(f"wrote {png_path}")


if __name__ == "__main__":
    main()