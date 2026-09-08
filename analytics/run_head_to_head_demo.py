"""Run the head-to-head analytics demo on the master XC sabermetrics DB."""

from __future__ import annotations

import xml.etree.ElementTree as ET

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np

from xc_sabermetrics import (
    MASTER_XML_DEFAULT,
    build_runner_table,
    fit_sigma_model,
    fmt_time,
    generate_pace_sheet,
    reconstruct_team_from_narrative,
    simulate_meet,
)


def narrative_for(team_name: str) -> str:
    root = ET.parse(MASTER_XML_DEFAULT).getroot()
    for p in root.findall(".//Historical_Team_Depth_Development/HistoricalProfile"):
        if p.get("teamName") == team_name:
            return p.text or ""
    raise KeyError(f"no HistoricalProfile for {team_name}")


def main() -> None:
    df = build_runner_table()
    print("=== 1. MASTER RUNNER TABLE ===")
    print(f"profiles parsed: {len(df)}  ({df['has_full_params'].sum()} with full mu/25pct markers)")
    print(df[["name", "school", "gender", "seas_best_s", "seas_ave_s", "seas_25pct_s", "sigma_s"]].to_string(index=False))

    model = fit_sigma_model(df)
    print("\n=== 2. SIGMA MODEL (mu -> sigma regression) ===")
    print(f"sigma = {model['intercept']:.2f} + {model['slope']:.4f} * mu_sec  (n={model['n']})")

    print("\n=== 3. COURSE-ADJUSTED PACE SHEET ===")
    for runner_name, corr in [("EDWARD CHESEREK", 0.0), ("EDWARD CHESEREK", 30.0)]:
        row = df[df["name"].str.upper() == runner_name].iloc[0].to_dict()
        sheet = generate_pace_sheet(row, course_correction_seconds=corr)
        print(f"\n{sheet['name']} — {sheet['school']} | base 5K {sheet['base_5k']} | correction {sheet['course_correction']} | expected range {sheet['expected_range']}")
        for s in sheet["splits"]:
            print(f"  {s['split']:22} elapsed {s['elapsed']:9}  (~{s['pace_per_mile']}/mi)")

    print("\n=== 4. RECONSTRUCTED REAL ROSTERS (2018 NXN boys) ===")
    teams = {
        "American Fork": reconstruct_team_from_narrative("American Fork", narrative_for("American Fork"), 2018, model),
        "Southlake Carroll": reconstruct_team_from_narrative("Southlake Carroll", narrative_for("Southlake Carroll"), 2018, model),
    }
    for name, roster in teams.items():
        print(f"\n{name} — {len(roster)} runners (season avg = mu, sigma from model)")
        for r in roster:
            print(f"  {r['name']:24} mu {fmt_time(r['mu_s'])}  sigma {r['sigma_s']:.1f}s")

    print("\n=== 5. MONTE CARLO HEAD-TO-HEAD ===")
    scenarios = [
        ("neutral reference course (0s / 0s)", None, None),
        ("muddy shared course (+30s / +30s) — identical, shows invariance", 30.0, 30.0),
        ("AF on a hard course, SLC on a fast one (+45s / +15s)", 45.0, 15.0),
        ("SLC on a hard course, AF on a fast one (+15s / +45s)", 15.0, 45.0),
    ]
    results = {}
    for label, ca, cb in scenarios:
        res = simulate_meet(
            teams["American Fork"],
            teams["Southlake Carroll"],
            num_simulations=10000,
            course_correction_seconds=0.0,
            correction_a=ca if ca is not None else 0.0,
            correction_b=cb if cb is not None else 0.0,
            seed=2026,
        )
        results[label] = res
        print(f"\n{label}")
        print(f"  {res['team_a_name']:17} score {res['mean_score_a']:6.2f} ± {res['sd_score_a']:.2f}   win {res['p_a']*100:5.1f}%")
        print(f"  {res['team_b_name']:17} score {res['mean_score_b']:6.2f} ± {res['sd_score_b']:.2f}   win {res['p_b']*100:5.1f}%")
        print(f"  tie {res['p_tie']*100:.1f}%  |  mean margin (A-B) {res['mean_margin']:+.2f} pts  ± {res['sd_margin']:.2f}")

    _plot(results["neutral reference course (0s / 0s)"], results["AF on a hard course, SLC on a fast one (+45s / +15s)"])
    print("\ncontext: full 22-team 2018 NXN field, American Fork finished 7th (247 pts), "
          "Southlake Carroll 20th (410 pts) — other teams' displacers change scoring, "
          "so head-to-head odds are not the same as full-field finishes.")
    print("\nsaved analytics/output/scoring_distribution.png")


def _plot(res: dict, res_tilt: dict) -> None:
    fig, axes = plt.subplots(1, 3, figsize=(17, 5), constrained_layout=True)

    ax = axes[0]
    bins = np.arange(18, 45)
    ax.hist(res["score_a"], bins=bins, alpha=0.55, color="#1f77b4", label=res["team_a_name"], density=True)
    ax.hist(res["score_b"], bins=bins, alpha=0.55, color="#d62728", label=res["team_b_name"], density=True)
    ax.axvline(res["mean_score_a"], color="#1f77b4", ls="--", lw=1.2)
    ax.axvline(res["mean_score_b"], color="#d62728", ls="--", lw=1.2)
    ax.set_xlabel("Team score (top-5 places, lower is better)")
    ax.set_ylabel("Density")
    ax.set_title("Neutral course: score distributions\n(lower wins)")
    ax.legend()

    ax = axes[1]
    margin = res["score_a"] - res["score_b"]
    ax.hist(margin, bins=40, color="#2ca02c", alpha=0.7, density=True)
    ax.axvline(0, color="black", lw=1.2)
    ax.set_xlabel("Margin (AF score − SLC score)")
    ax.set_ylabel("Density")
    ax.set_title(f"Neutral course margin — AF {res['p_a']*100:.1f}%, "
                 f"SLC {res['p_b']*100:.1f}%, tie {res['p_tie']*100:.1f}%")

    ax = axes[2]
    bins = np.arange(18, 55)
    ax.hist(res_tilt["score_a"], bins=bins, alpha=0.55, color="#1f77b4", label=res_tilt["team_a_name"], density=True)
    ax.hist(res_tilt["score_b"], bins=bins, alpha=0.55, color="#d62728", label=res_tilt["team_b_name"], density=True)
    ax.axvline(res_tilt["mean_score_a"], color="#1f77b4", ls="--", lw=1.2)
    ax.axvline(res_tilt["mean_score_b"], color="#d62728", ls="--", lw=1.2)
    ax.set_xlabel("Team score")
    ax.set_ylabel("Density")
    ax.set_title(f"Course tilt (AF +45s, SLC +15s)\nAF {res_tilt['p_a']*100:.1f}% / SLC {res_tilt['p_b']*100:.1f}% / tie {res_tilt['p_tie']*100:.1f}%")
    ax.legend()

    fig.suptitle(f"{res['team_a_name']} vs {res['team_b_name']} (2018 NXN boys, reconstructed rosters) — "
                 f"{res['num_simulations']} simulations per scenario")
    fig.savefig("output/scoring_distribution.png", dpi=150)


if __name__ == "__main__":
    main()