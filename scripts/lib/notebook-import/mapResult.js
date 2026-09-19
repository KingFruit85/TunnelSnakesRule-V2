"use strict";

const WINNER_RE = /winner|-\s*win\b|\bwin\b/i;
const LOSER_RE = /loser|\bloss\b|\blose\b/i;
const DEAD_RE = /dead|killed/i;
const SURVIVED_RE = /survived|alive|escaped/i;

function extractScore(resultRaw) {
  const match = String(resultRaw).match(/-?\d+(\.\d+)?/);
  // leaderboard_results.score is an integer column - a half-point score
  // (seen for real: Glass Road recorded "17.5") would otherwise fail at
  // the DB with a type error after the play row was already inserted.
  return match ? Math.round(Number(match[0])) : null;
}

function mapLeaderboard(entry) {
  if (entry.formatType !== "score") {
    return {
      ok: false,
      reason: `Expected formatType "score" for a leaderboard game, got "${entry.formatType}"`,
    };
  }
  const rows = [];
  for (const p of entry.participants) {
    const score = extractScore(p.resultRaw);
    if (score === null) {
      return { ok: false, reason: `No numeric score found in "${p.resultRaw}" for player ${p.playerId}` };
    }
    rows.push({ playerId: p.playerId, score });
  }
  return { ok: true, table: "leaderboardResults", rows };
}

function mapSingleWinnerOrLoser(rules, entry) {
  const isWinner = rules.winCondition === "single_winner";
  const keyword = isWinner ? WINNER_RE : LOSER_RE;
  const matches = entry.participants.filter((p) => keyword.test(p.resultRaw));
  if (matches.length !== 1) {
    return {
      ok: false,
      reason: `Expected exactly one participant matching a ${isWinner ? "winner" : "loser"} keyword, found ${matches.length}`,
    };
  }
  const selectedId = matches[0].playerId;
  const rows = entry.participants.map((p) => ({
    playerId: p.playerId,
    won: isWinner ? p.playerId === selectedId : p.playerId !== selectedId,
  }));
  return { ok: true, table: "outcomeResults", rows };
}

function mapTeamBased(entry) {
  if (entry.participants.some((p) => !p.team)) {
    return { ok: false, reason: "Every participant needs a team for a team_based game" };
  }
  const winningTeams = new Set(
    entry.participants.filter((p) => WINNER_RE.test(p.resultRaw)).map((p) => p.team)
  );
  if (winningTeams.size !== 1) {
    return { ok: false, reason: `Expected exactly one winning team, found ${winningTeams.size}` };
  }
  const winningTeam = [...winningTeams][0];
  const rows = entry.participants.map((p) => ({ playerId: p.playerId, team: p.team, won: p.team === winningTeam }));
  return { ok: true, table: "teamResults", rows };
}

function mapTeamScored(rules, entry) {
  if (entry.participants.some((p) => !p.team)) {
    return { ok: false, reason: "Every participant needs a team for a team_scored game" };
  }
  const scored = entry.participants.map((p) => ({ ...p, score: extractScore(p.resultRaw) }));
  if (scored.some((p) => p.score === null)) {
    return { ok: false, reason: "Every participant needs a numeric score for a team_scored game" };
  }
  const totals = new Map();
  for (const p of scored) {
    totals.set(p.team, (totals.get(p.team) ?? 0) + p.score);
  }
  const ranked = [...totals.entries()].sort(([, a], [, b]) =>
    rules.scoringDirection === "low" ? a - b : b - a
  );
  const isTie = ranked.length > 1 && ranked[0][1] === ranked[1][1];
  const winningTeam = isTie ? null : ranked[0]?.[0];
  const rows = scored.map((p) => ({
    playerId: p.playerId,
    team: p.team,
    score: p.score,
    won: !isTie && p.team === winningTeam,
  }));
  return { ok: true, table: "teamResults", rows };
}

// Matches a participant's raw result text to one of the game's two hidden
// roles. Tries the actual configured labels first, then falls back to the
// two literal words the source notebooks use for Betrayal at House on the
// Hill ("Hero" / "Betrager") which don't share a prefix with the catalog's
// "Heroes" / "Traitor" labels.
function roleFor(resultRaw, rules) {
  const text = resultRaw.toLowerCase();
  if (rules.roleOneLabel && text.includes(rules.roleOneLabel.toLowerCase().slice(0, 4))) return rules.roleOneLabel;
  if (rules.roleTwoLabel && text.includes(rules.roleTwoLabel.toLowerCase().slice(0, 4))) return rules.roleTwoLabel;
  if (/hero/i.test(text)) return rules.roleOneLabel;
  if (/betray|betrag/i.test(text)) return rules.roleTwoLabel;
  return null;
}

// Determines a role group's outcome from its members' raw text: "alive" if
// any member shows a survived/escaped signal, "eliminated" if every member
// shows a dead/killed signal, "unknown" otherwise (e.g. bare role labels
// with no individual outcome recorded at all - commonly the shape for the
// majority side in games like Escape the Aliens in Outer Space, where only
// the minority side's fate ever gets written down).
function roleGroupStatus(members) {
  if (members.some((p) => SURVIVED_RE.test(p.resultRaw))) return "alive";
  if (members.length > 0 && members.every((p) => DEAD_RE.test(p.resultRaw))) return "eliminated";
  return "unknown";
}

function mapHiddenTraitor(rules, entry) {
  const withRoles = entry.participants.map((p) => ({ ...p, role: roleFor(p.resultRaw, rules) }));
  if (withRoles.some((p) => !p.role)) {
    return { ok: false, reason: "Could not match every participant's result to a known role label" };
  }

  const roleOneMembers = withRoles.filter((p) => p.role === rules.roleOneLabel);
  const roleTwoMembers = withRoles.filter((p) => p.role === rules.roleTwoLabel);
  if (roleOneMembers.length === 0 || roleTwoMembers.length === 0) {
    return {
      ok: false,
      reason: `Expected at least one ${rules.roleOneLabel} and one ${rules.roleTwoLabel} participant`,
    };
  }

  // The minority/traitor side's own fate decides the winner whenever it's
  // recorded (matches the simple single-traitor case: traitor survived ->
  // traitor wins, traitor dead -> the other side wins) - any number of
  // traitor-role participants is supported, not just exactly one. Falling
  // back to the majority side's fate covers games where the notebook only
  // ever marks the minority side's outcome, leaving the majority as bare
  // role labels with nothing to read individually.
  let winningRole;
  const roleTwoStatus = roleGroupStatus(roleTwoMembers);
  if (roleTwoStatus === "alive") {
    winningRole = rules.roleTwoLabel;
  } else if (roleTwoStatus === "eliminated") {
    winningRole = rules.roleOneLabel;
  } else {
    const roleOneStatus = roleGroupStatus(roleOneMembers);
    if (roleOneStatus === "alive") {
      winningRole = rules.roleOneLabel;
    } else if (roleOneStatus === "eliminated") {
      winningRole = rules.roleTwoLabel;
    } else {
      return { ok: false, reason: "Could not determine which side won from the recorded outcomes" };
    }
  }

  const rows = withRoles.map((p) => ({ playerId: p.playerId, team: p.role, won: p.role === winningRole }));
  return { ok: true, table: "teamResults", rows };
}

function mapCooperative(entry) {
  if (entry.participants.length === 0) {
    return { ok: false, reason: "No participants recorded for this cooperative play" };
  }
  const wins = entry.participants.filter((p) => WINNER_RE.test(p.resultRaw));
  const losses = entry.participants.filter((p) => LOSER_RE.test(p.resultRaw));
  if (wins.length === 0 && losses.length === 0) {
    return { ok: false, reason: "Could not find a win/loss keyword for this cooperative play" };
  }
  const won = wins.length >= losses.length;
  const rows = entry.participants.map((p) => ({ playerId: p.playerId, won }));
  return { ok: true, table: "outcomeResults", rows };
}

function mapPlayToResultRows(rules, entry) {
  switch (rules.winCondition) {
    case "leaderboard":
      return mapLeaderboard(entry);
    case "single_winner":
    case "single_loser":
      return mapSingleWinnerOrLoser(rules, entry);
    case "team_based":
      return mapTeamBased(entry);
    case "team_scored":
      return mapTeamScored(rules, entry);
    case "hidden_traitor":
      return mapHiddenTraitor(rules, entry);
    case "cooperative":
      return mapCooperative(entry);
    default:
      return { ok: false, reason: `Unknown win condition: ${rules.winCondition}` };
  }
}

module.exports = { mapPlayToResultRows, extractScore };
