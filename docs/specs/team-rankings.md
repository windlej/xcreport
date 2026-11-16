# Team rankings rebuild

Status: Draft
Last updated: 2026-11-15

## Problem

`/rankings` and `/rankings/[division]` render empty on production. The `rankings` table has zero rows because no import or rating step writes to it. `data/seed.mjs` inserts fixture rows for local development, so the page looks complete until a production build.

The current page sorts by `rankings.top5_avg_seconds`, a raw time. Raw time compares different courses, so the board would mislead even with rows. The homepage rankings panel and `/compare` read the same empty table.

## Goals

- Publish a team leaderboard for each WIAA division and gender.
- Rank teams by course-adjusted performance, not raw time.
- Require enough meet history to make a board credible.
- Derive the board from imported results so every import and rating run updates it.
- Keep the page static and build-time, with no request-time database.
- Restore the primary nav link after the board passes acceptance.

## Non-goals

- Individual rankings. `/speed-ratings` already covers runners.
- Official team scores. `team_scores` remains the source for meet scores.
- A live ranking API.
- Historical boards before the current season. Add those after the current board works.

## Behavior

`/rankings` shows one card per division with the top three teams for boys and girls. Each row shows rank, team, team speed rating, and meet count. A team with two qualifying meets gets a `Provisional` tag. A division with no qualifying teams shows the existing empty state.

`/rankings/[division]` shows the top 30 teams for each gender with a gender toggle. Each row links to the team page and shows the team speed rating, meet count, and provisional status.

The homepage ranking panel shows the top five teams per division and gender once the board has data. `/compare` uses the same team rating and meet count.

## Data rules

Source tables:

- `results`: `school_id`, `gender`, `meet_id`, `time_seconds`, `speed_rating`.
- `meets`: `season_year`, `ranking_eligible`, `published`.
- `races`: `gender`, `distance_meters`.
- `schools`: `id`, `is_wa_school`.
- `school_classifications`: `school_id`, `season_year`, `classification`.

Rules:

- Include Washington schools only (`schools.is_wa_school = 1`).
- Include meets with `ranking_eligible = 1` and `published = 1`.
- Include 5,000 m races only.
- Include results with a non-null `speed_rating`.
- Group by school, gender, division, and season.
- For each school, gender, and meet, take the five fastest finishers by `time_seconds`. Require five finishers.
- The meet team rating is the average of those five `speed_rating` values.
- The season team rating is the average of the meet team ratings across every qualifying meet.
- A team needs two qualifying meets to appear. Two meets show `Provisional`. Three or more meets show a standard ranking.
- Rank by season team rating descending. Break ties by meet count, then school name.
- Use the season-specific `school_classifications.classification` for the division.

Query sketch:

```sql
WITH ranked AS (
  SELECT r.school_id, r.gender, r.meet_id, r.time_seconds, r.speed_rating,
         ROW_NUMBER() OVER (
           PARTITION BY r.school_id, r.gender, r.meet_id
           ORDER BY r.time_seconds ASC
         ) AS rn
  FROM results r
  JOIN meets m ON m.id = r.meet_id
  JOIN races ra ON ra.id = r.race_id
  WHERE m.season_year = ?
    AND m.ranking_eligible = 1
    AND m.published = 1
    AND ra.distance_meters = 5000
    AND r.speed_rating IS NOT NULL
), meet_rating AS (
  SELECT school_id, gender, meet_id,
         AVG(speed_rating) AS rating,
         COUNT(*) AS finishers
  FROM ranked
  WHERE rn <= 5
  GROUP BY school_id, gender, meet_id
  HAVING COUNT(*) = 5
)
SELECT sc.classification, mr.gender, mr.school_id,
       AVG(mr.rating) AS team_rating,
       COUNT(*) AS meet_count
FROM meet_rating mr
JOIN schools s ON s.id = mr.school_id
JOIN school_classifications sc
  ON sc.school_id = mr.school_id
 AND sc.season_year = ?
WHERE s.is_wa_school = 1
GROUP BY sc.classification, mr.gender, mr.school_id
HAVING COUNT(*) >= 2;
```

## Acceptance criteria

- `/rankings` shows at least one non-empty division in the 2026 season.
- Every ranked team has at least two qualifying meets.
- Every two-meet team carries the `Provisional` tag.
- Ranking order matches a manual query for 4A boys.
- A change to `results.speed_rating` changes the board after a rebuild.
- `/compare` shows a team rating and meet count for a team with a ranking.
- The homepage ranking panel matches `/rankings`.
- A division with no qualifying teams shows the empty state, not an error.
- The page builds without request-time database calls.
- The primary nav link is restored.

## Rollout

- Implement the aggregation in `src/lib/db.ts` and remove reads from the `rankings` table.
- Update `getRankings`, `getTeamSummaries`, `getDivisions`, the homepage panel, and `/compare`.
- Leave the `rankings` table in place until a later migration confirms no other consumer. Correct the table comment that claims the scraper pipeline populates it.
- No new import step. The board derives from `results` after `compute:ratings` runs.
- Deploy through the normal Cloudflare rebuild that follows an import or rating run.
- Verify the deployed 2026 board against a direct Turso query, including the 4A boys top five.
- Re-add the `Rankings` link to `src/components/Nav.astro` and update the README status.

## Open questions

- Use every qualifying meet or the best three? The draft uses every meet, which rewards consistency and keeps the rule simple.
- Is three meets the right minimum for a standard ranking, with two as provisional?
- Should a team's top five come from all heats at a meet, or only its classification race? The draft uses all heats, because the five fastest runners usually represent the varsity team.
- Should 2023 to 2025 boards ship with the first release, or wait for current-season validation?
