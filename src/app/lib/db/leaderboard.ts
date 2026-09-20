// src/app/lib/db/leaderboard.ts
//
// Pure winner-picking logic for `leaderboard` plays, shared by stats.ts and
// results.ts. Deliberately its own tiny module (not exported from either of
// those) so importing it doesn't create the results.ts <-> stats.ts
// circular dependency already flagged elsewhere in this codebase - both
// already safely import from ./rules for the same reason.

export type LeaderboardRow = {
  playerId: string;
  score: number;
  tiebreaker: number | null;
};

export type LeaderboardWinner<T extends LeaderboardRow> = { winner: T; tied: false } | { winner: null; tied: true };

// Picks the winning row from a leaderboard play's results. Ties on `score`
// are broken by `tiebreaker`, but only when EVERY tied row has one recorded
// - a partially-filled-in tiebreaker (or none at all) can't honestly
// resolve who actually won, so it's left tied rather than guessed, same as
// every other "don't guess" mapping in this app's import pipeline.
export function pickLeaderboardWinner<T extends LeaderboardRow>(
  rows: readonly T[],
  scoringDirection: "high" | "low" | null | undefined
): LeaderboardWinner<T> {
  if (rows.length === 0) {
    return { winner: null, tied: true };
  }
  const highWins = scoringDirection !== "low";
  const extreme = (values: number[]) => (highWins ? Math.max(...values) : Math.min(...values));

  const bestScore = extreme(rows.map((r) => r.score));
  const topRows = rows.filter((r) => r.score === bestScore);
  if (topRows.length === 1) {
    return { winner: topRows[0], tied: false };
  }

  if (topRows.every((r) => r.tiebreaker !== null)) {
    const tiebreakers = topRows.map((r) => r.tiebreaker as number);
    const bestTiebreaker = extreme(tiebreakers);
    const topByTiebreaker = topRows.filter((r) => r.tiebreaker === bestTiebreaker);
    if (topByTiebreaker.length === 1) {
      return { winner: topByTiebreaker[0], tied: false };
    }
  }

  return { winner: null, tied: true };
}
