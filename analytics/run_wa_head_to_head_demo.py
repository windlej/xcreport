"""Washington-focused head-to-head demo.

Matchup: Lewis and Clark vs Central Valley (2018 WIAA 4A State boys) — the
two Spokane GSL schools with per-runner season averages in the sabermetrics
profiles. Also demonstrates the xcreport DB loader that will power real
Mead-vs-LC once live results exist.
"""

from __future__ import annotations

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np

from xc_sabermetrics import (
    MASTER_XML_DEFAULT,
    build_runner_table,
    build_team_from_db,
    fit_sigma_model,
    fmt_time,
    generate_pace_sheet,
    simulate_meet,
)


def mk(name, mu_s, s):
    return {"name": name, "school": "", "mu_s": mu_s, "sigma_s": s}


def main() -> None:
    df = build_runner_table()
    model = fit_sigma_model(df)
    print(f"master profiles: {len(df)} parsed, sigma model: sigma = {model['intercept']:.2f} + {model['slope']:.4f}*mu")

    print("\n=== 1. COURSE-ADJUSTED PACE SHEET (WA runner) ===")
    for corr in [0.0, 22.0]:
        row = df[df["name"].str.upper() == "WIL SMITH"].iloc[0].to_dict()
        sheet = generate_pace_sheet(row, course_correction_seconds=corr)
        print(f"{sheet['name']} — {sheet['school']} | base {sheet['base_5k']} | correction {sheet['course_correction']}")
        for s in sheet["splits"]:
            print(f"  {s['split']:22} elapsed {s['elapsed']:9}  (~{s['pace_per_mile']}/mi)")

    print("\n=== 2. WASHINGTON ROSTERS (2018 WIAA 4A State boys, Spokane GSL) ===")
    lc = [
        mk("Wil Smith", 915.0, model["intercept"] + model["slope"] * 915.0),
        mk("Patrick North", 942.0, model["intercept"] + model["slope"] * 942.0),
        mk("LC R3 (interp)", 959.7, model["intercept"] + model["slope"] * 959.7),
        mk("LC R4 (interp)", 977.3, model["intercept"] + model["slope"] * 977.3),
        mk("Danny Maxwell", 995.0, model["intercept"] + model["slope"] * 995.0),
    ]
    cv = [
        mk("Ryan Kline", 910.0, model["intercept"] + model["slope"] * 910.0),
        mk("Evan Peters", 928.0, model["intercept"] + model["slope"] * 928.0),
        mk("Joseph Nicholls", 951.0, model["intercept"] + model["slope"] * 951.0),
        mk("Sheamus Mahoney", 953.0, model["intercept"] + model["slope"] * 953.0),
        mk("Tyler Hunter", 955.0, model["intercept"] + model["slope"] * 955.0),
        mk("Damon Sheneman", 980.0, model["intercept"] + model["slope"] * 980.0),
    ]
    for label, roster in [("Lewis and Clark", lc), ("Central Valley", cv)]:
        print(f"\n{label}:")
        for r in roster:
            print(f"  {r['name']:22} mu {fmt_time(r['mu_s'])}  sigma {r['sigma_s']:.1f}s")
        top5 = sorted(roster)[:5] if False else sorted(roster, key=lambda r: r["mu_s"])[:5]
        spread = top5[-1]["mu_s"] - top5[0]["mu_s"]
        print(f"  top-5 avg {fmt_time(sum(r['mu_s'] for r in top5) / 5)}  |  1-to-5 spread {int(spread)}s")

    print("\n=== 3. MONTE CARLO HEAD-TO-HEAD ===")
    scenarios = [
        ("neutral: Sun Willows reference (0s / 0s)", None, None),
        ("shared slow course: league @ Plantes Ferry (+8.5s / +8.5s) — invariance", 8.5, 8.5),
        ("LC front-runner off day (+25s / +5s)", 25.0, 5.0),
        ("CV pack off night (+5s / +25s)", 5.0, 25.0),
    ]
    results = {}
    for label, ca, cb in scenarios:
        res = simulate_meet(lc, cv, num_simulations=10000, correction_a=ca, correction_b=cb, seed=2026)
        results[label] = res
        print(f"\n{label}")
        print(f"  Lewis and Clark  score {res['mean_score_a']:6.2f} ± {res['sd_score_a']:.2f}   win {res['p_a']*100:5.1f}%")
        print(f"  Central Valley    score {res['mean_score_b']:6.2f} ± {res['sd_score_b']:.2f}   win {res['p_b']*100:5.1f}%")
        print(f"  tie {res['p_tie']*100:.1f}%  |  mean margin (LC-CV) {res['mean_margin']:+.2f} pts  ± {res['sd_margin']:.2f}")

    _plot(results, "neutral: Sun Willows reference (0s / 0s)",
          "shared slow course: league @ Plantes Ferry (+8.5s / +8.5s) — invariance")
    print("\nsaved analytics/output/scoring_distribution_wa.png")

    print("\n=== 4. XCREPORT DB LOADER (real results path -> Mead vs Lewis and Clark) ===")
    for team, path, season in [("Mead", "../data/xcreport.db", 2026), ("Lewis and Clark", "../data/xcreport.db", 2026)]:
        out = build_team_from_db(path, team, season, gender="M")
        roster = out["roster"]
        if out["warn"]:
            print(f"  {team}: {out['warn']}")
            continue
        print(f"  {team}: {len(roster)} athletes (member-level derived mu/sigma, sabermetrics formula)")
        for r in roster:
            print(f"    {r['name']:20} mu {fmt_time(r['mu_s'])}  sigma {r['sigma_s']:.1f}s  ({r['n_results']} results)")


def _plot(results: dict, neutral_key: str, shared_key: str) -> None:
    res = results[neutral_key]
    res_shared = results[shared_key]
    res_a = results["LC front-runner off day (+25s / +5s)"]
    fig, axes = plt.subplots(1, 3, figsize=(17, 5), constrained_layout=True)

    ax = axes[0]
    bins = np.arange(15, 52)
    ax.hist(res["score_a"], bins=bins, alpha=0.55, color="#1f77b4", label="Lewis and Clark", density=True)
    ax.hist(res["score_b"], bins=bins, alpha=0.55, color="#d62728", label="Central Valley", density=True)
    ax.axvline(res["mean_score_a"], color="#1f77b4", ls="--", lw=1.2)
    ax.axvline(res["mean_score_b"], color="#d62728", ls="--", lw=1.2)
    ax.set_xlabel("Team score (top-5 places, lower wins)")
    ax.set_ylabel("Density")
    ax.set_title("Sun Willows reference: score distributions")
    ax.legend()

    ax = axes[1]
    bins = np.arange(15, 52)
    ax.hist(res_shared["score_a"], bins=bins, alpha=0.55, color="#1f77b4", label="Lewis and Clark", density=True)
    ax.hist(res_shared["score_b"], bins=bins, alpha=0.55, color="#d62728", label="Central Valley", density=True)
    ax.set_xlabel("Team score")
    ax.set_ylabel("Density")
    ax.set_title(f"Shared course (+8.5s both) — identical:\nshared corrections cancel in a head-to-head")
    ax.legend()

    ax = axes[2]
    bins = np.arange(15, 60)
    ax.hist(res_a["score_a"], bins=bins, alpha=0.55, color="#1f77b4", label="Lewis and Clark", density=True)
    ax.hist(res_a["score_b"], bins=bins, alpha=0.55, color="#d62728", label="Central Valley", density=True)
    ax.axvline(res_a["mean_score_a"], color="#1f77b4", ls="--", lw=1.2)
    ax.axvline(res_a["mean_score_b"], color="#d62728", ls="--", lw=1.2)
    ax.set_xlabel("Team score")
    ax.set_ylabel("Density")
    ax.set_title(f"LC off day (LC +25s, CV +5s)\nLC {res_a['p_a']*100:.1f}% / CV {res_a['p_b']*100:.1f}% / tie {res_a['p_tie']*100:.1f}%")
    ax.legend()

    fig.suptitle("Lewis and Clark vs Central Valley — 2018 WIAA 4A State boys (Spokane GSL) — "
                 f"{res['num_simulations']} simulations per scenario")
    fig.savefig("output/scoring_distribution_wa.png", dpi=150)


if __name__ == "__main__":
    main()