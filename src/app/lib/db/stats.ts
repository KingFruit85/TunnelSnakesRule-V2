// src/app/lib/db/stats.ts
//
// Reads only. Aggregates the per-club "Club stats" screen: total
// sessions/plays, and a per-member wins/played leaderboard.
//
// Win attribution reuses the "won" boolean writeResultRows (in
// results-actions.ts) already writes for every non-leaderboard condition -
// team_based, team_scored, hidden_traitor, cooperative, single_winner, and
// single_loser all store the correct per-player winner as teamResults.won /
// outcomeResults.won at write time. Only leaderboard_results has no "won"
// column, since the winner there depends on the game's scoring direction,
// so that's the one branch this function computes itself, via
// resolveEffectiveRules - the same source of truth writeResultRows used
// when the play was recorded.
import "server-only";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/db/client";
import {
  sessions,
  plays,
  leaderboardResults,
  teamResults,
  outcomeResults,
} from "@/db/schema";

type LeaderboardResultRow = typeof leaderboardResults.$inferSelect;
type TeamResultRow = typeof teamResults.$inferSelect;
type OutcomeResultRow = typeof outcomeResults.$inferSelect;
import { resolveEffectiveRules, type EffectiveRules } from "./rules";
import { getAllPlayersInClub } from "./sessions";
import { pickLeaderboardWinner } from "./leaderboard";
import { getBoardgameById } from "./games";

export type ClubStatsRow = {
  playerId: string;
  name: string;
  wins: number;
  played: number;
};

export type ClubStats = {
  sessionCount: number;
  playCount: number;
  leaderboard: ClubStatsRow[];
  yetToPlay: ClubStatsRow[];
};

function groupByPlayId<T extends { playId: string }>(rows: T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const bucket = grouped.get(row.playId);
    if (bucket) {
      bucket.push(row);
    } else {
      grouped.set(row.playId, [row]);
    }
  }
  return grouped;
}

export async function getClubStats(clubId: string): Promise<ClubStats> {
  const clubSessions = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.clubId, clubId), isNull(sessions.deletedAt)));
  const sessionIds = clubSessions.map((s) => s.id);

  const members = await getAllPlayersInClub(clubId);
  const tally = new Map<string, ClubStatsRow>(
    members.map((m) => [m.id, { playerId: m.id, name: m.name, wins: 0, played: 0 }])
  );

  if (sessionIds.length === 0) {
    const yetToPlay = [...tally.values()].sort((a, b) => a.name.localeCompare(b.name));
    return { sessionCount: 0, playCount: 0, leaderboard: [], yetToPlay };
  }

  const sessionPlays = await db.select().from(plays).where(inArray(plays.sessionId, sessionIds));
  const playIds = sessionPlays.map((p) => p.id);

  // Batched, not N+1: one query per result table across every play id in
  // this club's entire history, rather than one query per play. Same
  // pattern as getAllPlayersBySessionId in sessions.ts.
  const [leaderboardByPlay, teamByPlay, outcomeByPlay]: [
    Map<string, LeaderboardResultRow[]>,
    Map<string, TeamResultRow[]>,
    Map<string, OutcomeResultRow[]>,
  ] =
    playIds.length === 0
      ? [new Map(), new Map(), new Map()]
      : await Promise.all([
          db
            .select()
            .from(leaderboardResults)
            .where(inArray(leaderboardResults.playId, playIds))
            .then(groupByPlayId),
          db
            .select()
            .from(teamResults)
            .where(inArray(teamResults.playId, playIds))
            .then(groupByPlayId),
          db
            .select()
            .from(outcomeResults)
            .where(inArray(outcomeResults.playId, playIds))
            .then(groupByPlayId),
        ]);

  // The same game can recur across many plays in a club's history - cache
  // resolveEffectiveRules per gameId so it's only resolved once per call
  // rather than once per play.
  const rulesByGameId = new Map<string, EffectiveRules>();
  async function getRules(gameId: string): Promise<EffectiveRules> {
    const cached = rulesByGameId.get(gameId);
    if (cached) return cached;
    const rules = await resolveEffectiveRules(clubId, gameId);
    rulesByGameId.set(gameId, rules);
    return rules;
  }

  for (const play of sessionPlays) {
    const leaderboardRows = leaderboardByPlay.get(play.id) ?? [];
    const teamRows = teamByPlay.get(play.id) ?? [];
    const outcomeRows = outcomeByPlay.get(play.id) ?? [];

    const participantIds = [
      ...leaderboardRows.map((r) => r.playerId),
      ...teamRows.map((r) => r.playerId),
      ...outcomeRows.map((r) => r.playerId),
    ];
    for (const id of participantIds) {
      const row = tally.get(id);
      if (row) row.played += 1;
    }

    let winnerIds: string[];
    if (leaderboardRows.length > 0) {
      // NOTE: this deliberately resolves scoring direction via
      // resolveEffectiveRules (club-variant-aware), which can disagree with
      // results.ts's getEventWinner - that function reads games.scoringDirection
      // directly off the base game and ignores any clubGameVariants override.
      // getClubStats is intentionally more correct here; reconciling the two
      // is a known follow-up, out of scope for this task.
      const rules = await getRules(play.gameId);
      const { winner } = pickLeaderboardWinner(leaderboardRows, rules.scoringDirection);
      winnerIds = winner ? [winner.playerId] : [];
    } else if (teamRows.length > 0) {
      winnerIds = teamRows.filter((r) => r.won).map((r) => r.playerId);
    } else {
      winnerIds = outcomeRows.filter((r) => r.won).map((r) => r.playerId);
    }
    for (const id of winnerIds) {
      const row = tally.get(id);
      if (row) row.wins += 1;
    }
  }

  const leaderboard = [...tally.values()]
    .filter((row) => row.played > 0)
    .sort((a, b) => b.wins - a.wins || b.played - a.played);

  const yetToPlay = [...tally.values()]
    .filter((row) => row.played === 0)
    .sort((a, b) => a.name.localeCompare(b.name));

  return {
    sessionCount: clubSessions.length,
    // Excludes DNF plays - "results logged" should count plays that actually
    // produced a result, not ones abandoned partway through.
    playCount: sessionPlays.filter((p) => !p.dnf).length,
    leaderboard,
    yetToPlay,
  };
}

export type GameClubStats = {
  gameId: string;
  gameName: string;
  timesPlayed: number;
  firstPlayedAt: Date | null;
  lastPlayedAt: Date | null;
  leaderboard: ClubStatsRow[];
};

// Same win-attribution approach as getClubStats above, just scoped to a
// single game's plays within this club rather than every game.
export async function getGameStatsForClub(clubId: string, gameId: string): Promise<GameClubStats> {
  const game = await getBoardgameById(gameId);

  const clubSessions = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.clubId, clubId), isNull(sessions.deletedAt)));
  const sessionIds = clubSessions.map((s) => s.id);
  const sessionDateById = new Map(clubSessions.map((s) => [s.id, s.date]));

  const members = await getAllPlayersInClub(clubId);
  const tally = new Map<string, ClubStatsRow>(
    members.map((m) => [m.id, { playerId: m.id, name: m.name, wins: 0, played: 0 }])
  );

  const empty: GameClubStats = {
    gameId,
    gameName: game.name,
    timesPlayed: 0,
    firstPlayedAt: null,
    lastPlayedAt: null,
    leaderboard: [],
  };
  if (sessionIds.length === 0) return empty;

  const allGamePlays = await db
    .select()
    .from(plays)
    .where(and(inArray(plays.sessionId, sessionIds), eq(plays.gameId, gameId)));
  // DNF plays are excluded entirely from this view - timesPlayed,
  // first/lastPlayedAt, and the win-rate leaderboard should all describe
  // completed plays, not attempts abandoned partway through.
  const gamePlays = allGamePlays.filter((p) => !p.dnf);
  if (gamePlays.length === 0) return empty;

  const playIds = gamePlays.map((p) => p.id);
  const [leaderboardByPlay, teamByPlay, outcomeByPlay]: [
    Map<string, LeaderboardResultRow[]>,
    Map<string, TeamResultRow[]>,
    Map<string, OutcomeResultRow[]>,
  ] = await Promise.all([
    db.select().from(leaderboardResults).where(inArray(leaderboardResults.playId, playIds)).then(groupByPlayId),
    db.select().from(teamResults).where(inArray(teamResults.playId, playIds)).then(groupByPlayId),
    db.select().from(outcomeResults).where(inArray(outcomeResults.playId, playIds)).then(groupByPlayId),
  ]);

  // Only ever one game here, so the rules are resolved at most once (unlike
  // getClubStats's per-gameId cache, which covers many games in one call).
  let rules: EffectiveRules | null = null;

  let firstPlayedAt: Date | null = null;
  let lastPlayedAt: Date | null = null;

  for (const play of gamePlays) {
    const date = sessionDateById.get(play.sessionId) ?? null;
    if (date && (!firstPlayedAt || date < firstPlayedAt)) firstPlayedAt = date;
    if (date && (!lastPlayedAt || date > lastPlayedAt)) lastPlayedAt = date;

    const leaderboardRows = leaderboardByPlay.get(play.id) ?? [];
    const teamRows = teamByPlay.get(play.id) ?? [];
    const outcomeRows = outcomeByPlay.get(play.id) ?? [];

    const participantIds = [
      ...leaderboardRows.map((r) => r.playerId),
      ...teamRows.map((r) => r.playerId),
      ...outcomeRows.map((r) => r.playerId),
    ];
    for (const id of participantIds) {
      const row = tally.get(id);
      if (row) row.played += 1;
    }

    let winnerIds: string[];
    if (leaderboardRows.length > 0) {
      if (!rules) rules = await resolveEffectiveRules(clubId, gameId);
      const { winner } = pickLeaderboardWinner(leaderboardRows, rules.scoringDirection);
      winnerIds = winner ? [winner.playerId] : [];
    } else if (teamRows.length > 0) {
      winnerIds = teamRows.filter((r) => r.won).map((r) => r.playerId);
    } else {
      winnerIds = outcomeRows.filter((r) => r.won).map((r) => r.playerId);
    }
    for (const id of winnerIds) {
      const row = tally.get(id);
      if (row) row.wins += 1;
    }
  }

  const leaderboard = [...tally.values()]
    .filter((row) => row.played > 0)
    .sort((a, b) => b.wins / b.played - a.wins / a.played || b.wins - a.wins);

  return {
    gameId,
    gameName: game.name,
    timesPlayed: gamePlays.length,
    firstPlayedAt,
    lastPlayedAt,
    leaderboard,
  };
}

// "Attended" means recorded a result in at least one play of that session -
// same historical-participation definition getAllPlayersBySessionId (in
// sessions.ts) already uses, just counted per session rather than resolved
// into a player list. Keyed by playerId rather than scoped to current
// members, so a player who has since left the club (or been removed - see
// removePlayerFromClub) still keeps their historical count if ever looked
// up; callers scope this to current members themselves.
export async function getSessionAttendanceCounts(clubId: string): Promise<Map<string, number>> {
  const clubSessions = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.clubId, clubId), isNull(sessions.deletedAt)));
  const sessionIds = clubSessions.map((s) => s.id);
  if (sessionIds.length === 0) return new Map();

  const sessionPlays = await db
    .select({ id: plays.id, sessionId: plays.sessionId })
    .from(plays)
    .where(inArray(plays.sessionId, sessionIds));
  const playIds = sessionPlays.map((p) => p.id);
  if (playIds.length === 0) return new Map();
  const sessionIdByPlayId = new Map(sessionPlays.map((p) => [p.id, p.sessionId]));

  const [leaderboardRows, teamRows, outcomeRows] = await Promise.all([
    db
      .select({ playId: leaderboardResults.playId, playerId: leaderboardResults.playerId })
      .from(leaderboardResults)
      .where(inArray(leaderboardResults.playId, playIds)),
    db
      .select({ playId: teamResults.playId, playerId: teamResults.playerId })
      .from(teamResults)
      .where(inArray(teamResults.playId, playIds)),
    db
      .select({ playId: outcomeResults.playId, playerId: outcomeResults.playerId })
      .from(outcomeResults)
      .where(inArray(outcomeResults.playId, playIds)),
  ]);

  const sessionIdsByPlayer = new Map<string, Set<string>>();
  for (const row of [...leaderboardRows, ...teamRows, ...outcomeRows]) {
    const sessionId = sessionIdByPlayId.get(row.playId);
    if (!sessionId) continue;
    const set = sessionIdsByPlayer.get(row.playerId) ?? new Set<string>();
    set.add(sessionId);
    sessionIdsByPlayer.set(row.playerId, set);
  }

  return new Map([...sessionIdsByPlayer].map(([playerId, sessionIdSet]) => [playerId, sessionIdSet.size]));
}
