// src/app/lib/db/results.ts
//
// Reads only. The one mutation (recordPlayResults) lives in
// results-actions.ts - see the header comment in players.ts for why this
// split exists.
import "server-only";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/db/client";
import {
  plays,
  sessions,
  games,
  leaderboardResults,
  teamResults,
  outcomeResults,
  players,
} from "@/db/schema";
import { GameAndWinner, PlayerResult, BoardGame } from "@/app/lib/definitions";
import { getBoardgameById } from "./games";
import { resolveEffectiveRules, type EffectiveRules } from "./rules";
import { pickLeaderboardWinner } from "./leaderboard";

type LeaderboardResultRow = typeof leaderboardResults.$inferSelect;
type TeamResultRow = typeof teamResults.$inferSelect;
type OutcomeResultRow = typeof outcomeResults.$inferSelect;

// Duplicated from stats.ts rather than imported/shared - it's a tiny, pure
// helper, and importing it from stats.ts here (or results.ts from there)
// risks the same kind of circular module dependency called out below for
// sessions.ts.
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

/** Every result row recorded for one play, in the old PlayerResult shape UI already consumes. */
export async function getPlayResultsForPlay(play: typeof plays.$inferSelect): Promise<PlayerResult[]> {
  const [leaderboardRows, teamRows, outcomeRows] = await Promise.all([
    db.select().from(leaderboardResults).where(eq(leaderboardResults.playId, play.id)),
    db.select().from(teamResults).where(eq(teamResults.playId, play.id)),
    db.select().from(outcomeResults).where(eq(outcomeResults.playId, play.id)),
  ]);

  return [
    ...leaderboardRows.map((row) => ({
      id: `${row.playId}-${row.playerId}`,
      playerId: row.playerId,
      gameId: play.gameId,
      sessionId: play.sessionId,
      result: String(row.score),
      eventId: play.id,
    } as PlayerResult)),
    ...teamRows.map((row) => ({
      id: `${row.playId}-${row.playerId}`,
      playerId: row.playerId,
      gameId: play.gameId,
      sessionId: play.sessionId,
      result: row.won ? "Won" : "Lost",
      team: row.team,
      eventId: play.id,
    } as PlayerResult)),
    ...outcomeRows.map((row) => ({
      id: `${row.playId}-${row.playerId}`,
      playerId: row.playerId,
      gameId: play.gameId,
      sessionId: play.sessionId,
      result: row.won ? "Won" : "Lost",
      eventId: play.id,
    } as PlayerResult)),
  ];
}

export async function getEventNotes(playId: string): Promise<string> {
  const [play] = await db.select().from(plays).where(eq(plays.id, playId));
  return play?.notes ?? "";
}

export async function getEventWinner(playId: string): Promise<GameAndWinner> {
  const [play] = await db.select().from(plays).where(eq(plays.id, playId));
  if (!play) {
    return { id: playId as any, winner: "" };
  }
  if (play.dnf) {
    return { id: playId as any, winner: "DNF" };
  }

  const [teamRows, outcomeRows] = await Promise.all([
    db.select().from(teamResults).where(eq(teamResults.playId, playId)),
    db.select().from(outcomeResults).where(eq(outcomeResults.playId, playId)),
  ]);

  if (teamRows.length > 0) {
    const winningRow = teamRows.find((row) => row.won);
    if (winningRow) {
      return { id: playId as any, winner: winningRow.team };
    }
    // No team_results row has won: true. team_based calls this "Tied"; a
    // hidden_traitor play instead uses the game's configured neitherLabel
    // ("The house wins" etc), resolved through the same club-variant-aware
    // path every other read site uses.
    const [session] = await db.select().from(sessions).where(eq(sessions.id, play.sessionId));
    const rules = session ? await resolveEffectiveRules(session.clubId, play.gameId) : null;
    const noWinnerLabel =
      rules?.winCondition === "hidden_traitor" && rules.neitherLabel ? rules.neitherLabel : "Tied";
    return { id: playId as any, winner: noWinnerLabel };
  }

  if (outcomeRows.length > 0) {
    const winningRow = outcomeRows.find((row) => row.won);
    if (!winningRow) {
      return { id: playId as any, winner: "Tied" };
    }
    const [winningPlayer] = await db.select().from(players).where(eq(players.id, winningRow.playerId));
    return { id: playId as any, winner: winningPlayer?.name ?? "Unknown" };
  }

  const leaderboardRows = await db
    .select()
    .from(leaderboardResults)
    .where(eq(leaderboardResults.playId, playId));

  if (leaderboardRows.length === 0) {
    return { id: playId as any, winner: "" };
  }

  const [game] = await db.select().from(games).where(eq(games.id, play.gameId));
  const { winner } = pickLeaderboardWinner(leaderboardRows, game?.scoringDirection);
  if (!winner) {
    return { id: playId as any, winner: "Tied" };
  }
  const [winningPlayer] = await db.select().from(players).where(eq(players.id, winner.playerId));
  return { id: playId as any, winner: winningPlayer?.name ?? "Unknown" };
}

export type GroupedBoardgameTotalPlays = {
  [gameName: string]: number;
};

export async function getPlayerEvents(playerId: string): Promise<GroupedBoardgameTotalPlays> {
  const [leaderboardRows, teamRows, outcomeRows] = await Promise.all([
    db.select({ playId: leaderboardResults.playId }).from(leaderboardResults).where(eq(leaderboardResults.playerId, playerId)),
    db.select({ playId: teamResults.playId }).from(teamResults).where(eq(teamResults.playerId, playerId)),
    db.select({ playId: outcomeResults.playId }).from(outcomeResults).where(eq(outcomeResults.playerId, playerId)),
  ]);

  const playIds = [...new Set([...leaderboardRows, ...teamRows, ...outcomeRows].map((r) => r.playId))];
  if (playIds.length === 0) {
    return {};
  }

  const playedGames = await db.select().from(plays).where(inArray(plays.id, playIds));
  const result: GroupedBoardgameTotalPlays = {};

  for (const play of playedGames) {
    const game = await getBoardgameById(play.gameId);
    result[game.name] = (result[game.name] ?? 0) + 1;
  }
  return result;
}

export type PlaySummary = {
  playId: string;
  gameId: string;
  gameName: string;
  summary: string;
  detail: string;
  notes: string | null;
  dnf: boolean;
};

// Computes the design doc's per-play summary/detail strings ("Holly won ·
// 11 pts", "Holly 11 · Dan 9 · You 8") at render time rather than storing
// them - the raw leaderboard/team/outcome rows are the source of truth.
// Deliberately does NOT reuse getEventWinner: that function collapses
// cooperative/single_winner/single_loser into "the name of one player with
// won:true", which is right for single_winner but wrong for cooperative
// ("Everyone won"/"The game won", not a player's name) and doesn't
// distinguish single_loser's "X lost" phrasing either. It also reads
// scoring direction off the base game only, ignoring club_game_variants -
// the same divergence already flagged in stats.ts's getClubStats. This
// function uses resolveEffectiveRules instead, matching getClubStats's
// approach, so both screens agree on which play a club's rules make a win.
export async function getSessionPlaySummaries(clubId: string, sessionId: string): Promise<PlaySummary[]> {
  // Scoped by clubId as well as sessionId, same reasoning as getSessionDetails
  // in sessions.ts: without this, a caller could read another club's play
  // results (scores, notes) by pairing its own clubId with a different
  // club's sessionId. A mismatched pair returns [] instead of leaking data.
  const [session] = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.clubId, clubId), isNull(sessions.deletedAt)));
  if (!session) {
    return [];
  }

  const sessionPlays = await db.select().from(plays).where(eq(plays.sessionId, sessionId));
  if (sessionPlays.length === 0) {
    return [];
  }
  const playIds = sessionPlays.map((p) => p.id);

  // Batched, not N+1: one query per result table across every play in this
  // session, rather than one query per play. Same pattern as
  // getClubStats in stats.ts.
  const [leaderboardByPlay, teamByPlay, outcomeByPlay]: [
    Map<string, LeaderboardResultRow[]>,
    Map<string, TeamResultRow[]>,
    Map<string, OutcomeResultRow[]>,
  ] = await Promise.all([
    db.select().from(leaderboardResults).where(inArray(leaderboardResults.playId, playIds)).then(groupByPlayId),
    db.select().from(teamResults).where(inArray(teamResults.playId, playIds)).then(groupByPlayId),
    db.select().from(outcomeResults).where(inArray(outcomeResults.playId, playIds)).then(groupByPlayId),
  ]);

  // Batched participant name lookup: one `players` query for every
  // participant across the whole session, not one per play. Still a direct
  // query against `players` rather than a reuse of sessions.ts's
  // getAllPlayersBySessionId, to avoid a results.ts -> sessions.ts circular
  // import (sessions.ts's toGameSession already imports getEventWinner /
  // getPlayResultsForPlay FROM results.ts).
  const allParticipantIds = [
    ...[...leaderboardByPlay.values()].flat().map((r) => r.playerId),
    ...[...teamByPlay.values()].flat().map((r) => r.playerId),
    ...[...outcomeByPlay.values()].flat().map((r) => r.playerId),
  ];
  const uniqueParticipantIds = [...new Set(allParticipantIds)];
  const nameRows = uniqueParticipantIds.length
    ? await db
        .select({ id: players.id, name: players.name })
        .from(players)
        .where(inArray(players.id, uniqueParticipantIds))
    : [];
  const nameById = new Map(nameRows.map((r) => [r.id, r.name]));
  const nameFor = (id: string) => nameById.get(id) ?? "Unknown";

  // The same game can recur across a session's plays - cache
  // resolveEffectiveRules and getBoardgameById per gameId so each is only
  // resolved once per call rather than once per play.
  const rulesByGameId = new Map<string, EffectiveRules>();
  async function getRules(gameId: string): Promise<EffectiveRules> {
    const cached = rulesByGameId.get(gameId);
    if (cached) return cached;
    const rules = await resolveEffectiveRules(clubId, gameId);
    rulesByGameId.set(gameId, rules);
    return rules;
  }
  const gameByGameId = new Map<string, BoardGame>();
  async function getGame(gameId: string): Promise<BoardGame> {
    const cached = gameByGameId.get(gameId);
    if (cached) return cached;
    const game = await getBoardgameById(gameId);
    gameByGameId.set(gameId, game);
    return game;
  }

  const summaries: PlaySummary[] = [];
  for (const play of sessionPlays) {
    const leaderboardRows = leaderboardByPlay.get(play.id) ?? [];
    const teamRows = teamByPlay.get(play.id) ?? [];
    const outcomeRows = outcomeByPlay.get(play.id) ?? [];
    const [game, rules] = await Promise.all([getGame(play.gameId), getRules(play.gameId)]);

    let summary = "";
    let detail = "";

    if (play.dnf) {
      summary = "DNF";
      detail = "Did not finish";
    } else if (leaderboardRows.length > 0) {
      const highWins = rules.scoringDirection !== "low";
      const sorted = [...leaderboardRows].sort((a, b) => (highWins ? b.score - a.score : a.score - b.score));
      const { winner } = pickLeaderboardWinner(leaderboardRows, rules.scoringDirection);
      summary = winner ? `${nameFor(winner.playerId)} won · ${winner.score} pts` : `Tied · ${sorted[0].score} pts`;
      detail = sorted
        .map((r) => (r.tiebreaker !== null ? `${nameFor(r.playerId)} ${r.score} (${r.tiebreaker})` : `${nameFor(r.playerId)} ${r.score}`))
        .join(" · ");
    } else if (teamRows.length > 0) {
      const winners = teamRows.filter((r) => r.won).map((r) => nameFor(r.playerId));
      const losers = teamRows.filter((r) => !r.won).map((r) => nameFor(r.playerId));
      const winningTeam = teamRows.find((r) => r.won)?.team;
      const isHiddenTraitor = rules.winCondition === "hidden_traitor";
      const noWinnerLabel = isHiddenTraitor && rules.neitherLabel ? rules.neitherLabel : "Tied";
      // hidden_traitor's stored `team` value is already the club's real role
      // label (e.g. "Traitor") - team_based's generic "Team A" prefix reads
      // oddly ("Team Traitor won") applied to a role name, so it's dropped
      // for hidden_traitor.
      summary = winningTeam ? (isHiddenTraitor ? `${winningTeam} won` : `Team ${winningTeam} won`) : noWinnerLabel;
      // When nobody won, winners is always empty (winningTeam is derived
      // from the same won:true rows) - "No one beat Christopher" reads as
      // nonsense for that case, so it falls back to the same "Played: ..."
      // phrasing the outcome-based branches below already use instead of
      // implying a beat relationship that didn't happen.
      detail = winningTeam ? `${winners.join(", ")} beat ${losers.join(", ") || "no one"}` : `Played: ${losers.join(", ")}`;
    } else if (rules.winCondition === "cooperative") {
      const anyWon = outcomeRows.some((r) => r.won);
      summary = anyWon ? "Everyone won" : "The game won";
      detail = outcomeRows.map((r) => nameFor(r.playerId)).join(", ");
    } else {
      const isSingleWinner = rules.winCondition === "single_winner";
      const picked = outcomeRows.find((r) => (isSingleWinner ? r.won : !r.won));
      const pickedName = picked ? nameFor(picked.playerId) : "Someone";
      summary = isSingleWinner ? `${pickedName} won` : `${pickedName} lost`;
      detail = `Played: ${outcomeRows.map((r) => nameFor(r.playerId)).join(", ")}`;
    }

    summaries.push({
      playId: play.id,
      gameId: play.gameId,
      gameName: game.name,
      summary,
      detail,
      notes: play.notes,
      dnf: play.dnf,
    });
  }
  return summaries;
}

export type PlayEditData = {
  gameId: string;
  notes: string;
  winCondition: EffectiveRules["winCondition"];
  scoringDirection: EffectiveRules["scoringDirection"];
  participantIds: string[];
  scoresByPlayerId: Record<string, number>;
  tiebreakersByPlayerId: Record<string, number>;
  teamByPlayerId: Record<string, string>;
  winningTeam: string | null;
  cooperativeWon: boolean | null;
  pickedPlayerId: string | null;
  dnf: boolean;
};

// Rehydrates an existing play's raw result data for the Edit result screen.
// Reads whichever ONE of the three result tables actually has rows for this
// play (recordPlayResults/updatePlayResults only ever write to one), and -
// critically - uses resolveEffectiveRules to tell cooperative apart from
// single_winner/single_loser, since all three write to outcome_results and
// are otherwise indistinguishable. Same reasoning already applied in
// getSessionPlaySummaries and getClubStats: never trust the base game's own
// winCondition/scoringDirection directly, always resolve club variants.
//
// Scoped by clubId as well as playId, joined through the play's session -
// same reasoning as getSessionDetails/getSessionPlaySummaries's fix: without
// this, a caller could read another club's play data (scores, notes) by
// pairing its own clubId with a different club's playId. A mismatched pair
// returns null instead of leaking data.
export async function getPlayForEdit(clubId: string, playId: string): Promise<PlayEditData | null> {
  const [play] = await db
    .select({ id: plays.id, gameId: plays.gameId, notes: plays.notes, dnf: plays.dnf })
    .from(plays)
    .innerJoin(sessions, eq(plays.sessionId, sessions.id))
    .where(and(eq(plays.id, playId), eq(sessions.clubId, clubId), isNull(sessions.deletedAt)));
  if (!play) {
    return null;
  }

  const rules = await resolveEffectiveRules(clubId, play.gameId);
  const base = {
    gameId: play.gameId,
    notes: play.notes ?? "",
    winCondition: rules.winCondition,
    scoringDirection: rules.scoringDirection,
  };

  // A DNF play has no rows in any result table to rehydrate - return the
  // game/notes/rules defaults (so the edit form still knows which
  // win-condition-specific fields to show if DNF gets unchecked) with
  // otherwise-empty participant data.
  if (play.dnf) {
    return {
      ...base,
      participantIds: [],
      scoresByPlayerId: {},
      tiebreakersByPlayerId: {},
      teamByPlayerId: {},
      winningTeam: null,
      cooperativeWon: null,
      pickedPlayerId: null,
      dnf: true,
    };
  }

  if (rules.winCondition === "leaderboard") {
    const rows = await db.select().from(leaderboardResults).where(eq(leaderboardResults.playId, playId));
    return {
      ...base,
      participantIds: rows.map((r) => r.playerId),
      scoresByPlayerId: Object.fromEntries(rows.map((r) => [r.playerId, r.score])),
      tiebreakersByPlayerId: Object.fromEntries(
        rows.filter((r) => r.tiebreaker !== null).map((r) => [r.playerId, r.tiebreaker as number])
      ),
      teamByPlayerId: {},
      winningTeam: null,
      cooperativeWon: null,
      pickedPlayerId: null,
      dnf: false,
    };
  }

  if (
    rules.winCondition === "team_based" ||
    rules.winCondition === "hidden_traitor" ||
    rules.winCondition === "team_scored"
  ) {
    const rows = await db.select().from(teamResults).where(eq(teamResults.playId, playId));
    const winningRow = rows.find((r) => r.won);
    return {
      ...base,
      participantIds: rows.map((r) => r.playerId),
      scoresByPlayerId:
        rules.winCondition === "team_scored"
          ? Object.fromEntries(rows.map((r) => [r.playerId, r.score ?? 0]))
          : {},
      tiebreakersByPlayerId: {},
      teamByPlayerId: Object.fromEntries(rows.map((r) => [r.playerId, r.team])),
      winningTeam: winningRow?.team ?? null,
      cooperativeWon: null,
      pickedPlayerId: null,
      dnf: false,
    };
  }

  // cooperative / single_winner / single_loser all write to outcome_results
  // with the correct per-player `won` already encoded at write time - so
  // "the winner" for single_winner, "the loser" for single_loser, and
  // "did everyone win" for cooperative are all just different READS of the
  // same won column, not different write shapes.
  const outcomeRows = await db.select().from(outcomeResults).where(eq(outcomeResults.playId, playId));
  if (rules.winCondition === "cooperative") {
    return {
      ...base,
      participantIds: outcomeRows.map((r) => r.playerId),
      scoresByPlayerId: {},
      tiebreakersByPlayerId: {},
      teamByPlayerId: {},
      winningTeam: null,
      cooperativeWon: outcomeRows.some((r) => r.won),
      pickedPlayerId: null,
      dnf: false,
    };
  }

  const picked = outcomeRows.find((r) => (rules.winCondition === "single_winner" ? r.won : !r.won));
  return {
    ...base,
    participantIds: outcomeRows.map((r) => r.playerId),
    scoresByPlayerId: {},
    tiebreakersByPlayerId: {},
    teamByPlayerId: {},
    winningTeam: null,
    cooperativeWon: null,
    pickedPlayerId: picked?.playerId ?? null,
    dnf: false,
  };
}
