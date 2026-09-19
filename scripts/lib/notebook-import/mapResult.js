"use strict";

const WINNER_RE = /winner|-\s*win\b|\bwin\b/i;
const LOSER_RE = /loser|\bloss\b|\blose\b/i;
const DEAD_RE = /dead|killed/i;
const SURVIVED_RE = /survived|alive|escaped/i;
const RANK_ONE_RE = /\b1st\b/i;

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
  let matches = entry.participants.filter((p) => keyword.test(p.resultRaw));
  // Some single_winner games (Coup, Flamme Rouge, Red 7...) get recorded as a
  // full ranking ("1st"/"2nd"/...) instead of a "winner" keyword. Only fall
  // back to rank when no keyword match was found at all, so an explicit
  // "winner"/"loser" tag always takes priority over a rank notation.
  if (matches.length === 0 && isWinner) {
    matches = entry.participants.filter((p) => RANK_ONE_RE.test(p.resultRaw));
  }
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
  const hasExplicitTeams = entry.participants.some((p) => p.team);

  if (hasExplicitTeams) {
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
    return buildTeamScoredRows(rules, scored, totals);
  }

  // Real case: Monikers/Moniters. The notebook has no explicit team field -
  // it just writes the same shared score next to every player on a team
  // (e.g. three players each recorded as "86 - Win") rather than labelling
  // teams. Infer a team per distinct score value. Unlike the explicit-team
  // case above, that repeated number already IS the team's total, not a
  // per-member contribution to sum - summing it would multiply the real
  // total by however many teammates share it.
  const scored = entry.participants.map((p) => {
    const score = extractScore(p.resultRaw);
    return { ...p, score, team: score === null ? null : `Team ${score}` };
  });
  if (scored.some((p) => p.score === null)) {
    return { ok: false, reason: "Every participant needs a numeric score for a team_scored game" };
  }
  const totals = new Map();
  for (const p of scored) {
    totals.set(p.team, p.score);
  }
  // Every participant shared the same score, so there's only one inferred
  // team and no opponent to have beaten - this isn't a team_scored result at
  // all (skip rather than mark everyone a winner by default).
  if (totals.size < 2) {
    return { ok: false, reason: "Could not infer separate teams - every participant had the same score" };
  }
  return buildTeamScoredRows(rules, scored, totals);
}

function buildTeamScoredRows(rules, scored, totals) {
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
// roles. Tries the actual configured labels first, then falls back to
// literal words the source notebooks use in place of the catalog's own
// labels: "Hero" / "Betrager" for Betrayal at House on the Hill (don't share
// a prefix with "Heroes" / "Traitor"), "German" for Sniper Elite's Defender
// side, and "Spy" for Avalon's Evil side (this group's own house term for
// the Assassin, e.g. "Spy - win (stabbed Merlin)"). These fallbacks are safe
// for the real Spyfall/Sniper Elite catalog entries too, since roleFor is
// always called with that specific game's own rules - a fallback only ever
// fires after the generic label-prefix check above it has already failed to
// match, so it can't hijack a role that a game's own configured label
// already recognized (e.g. Spyfall's role_two_label is literally "Spy",
// which the generic check matches directly, before any fallback runs).
function roleFor(resultRaw, rules) {
  const text = resultRaw.toLowerCase();
  if (rules.roleOneLabel && text.includes(rules.roleOneLabel.toLowerCase().slice(0, 4))) return rules.roleOneLabel;
  if (rules.roleTwoLabel && text.includes(rules.roleTwoLabel.toLowerCase().slice(0, 4))) return rules.roleTwoLabel;
  if (/hero/i.test(text)) return rules.roleOneLabel;
  if (/betray|betrag/i.test(text)) return rules.roleTwoLabel;
  if (/german/i.test(text)) return rules.roleOneLabel;
  if (/\bspy\b/i.test(text)) return rules.roleTwoLabel;
  return null;
}

// Determines a role group's outcome from its members' raw text: "alive" if
// any member shows a survived/escaped/winner signal, "eliminated" if every
// member shows a dead/killed/loser signal, "unknown" otherwise (e.g. bare
// role labels with no individual outcome recorded at all - commonly the
// shape for the majority side in games like Escape the Aliens in Outer
// Space, where only the minority side's fate ever gets written down). Winner
// loser keywords are included alongside dead/survived because several
// hidden_traitor games (e.g. Avalon) get recorded as "<role> - win" /
// "<role> - loss" rather than a life/death outcome.
function roleGroupStatus(members) {
  if (members.some((p) => SURVIVED_RE.test(p.resultRaw) || WINNER_RE.test(p.resultRaw))) return "alive";
  if (members.length > 0 && members.every((p) => DEAD_RE.test(p.resultRaw) || LOSER_RE.test(p.resultRaw))) {
    return "eliminated";
  }
  return "unknown";
}

function mapHiddenTraitor(rules, entry) {
  let withRoles = entry.participants.map((p) => ({ ...p, role: roleFor(p.resultRaw, rules) }));

  // A hidden_traitor game partitions every participant into exactly one of
  // its two configured roles - there's no third state. So when some
  // participants have no identifiable role text at all (commonly "(no
  // individual result written)" or a blank string - the notebook only
  // bothers writing down the notable side), and every participant who COULD
  // be identified turned out to share the same single role, the rest can
  // only be the other role. If the identified participants already span
  // both roles, the unmatched ones are genuinely ambiguous and this does
  // not guess.
  const unmatched = withRoles.filter((p) => !p.role);
  if (unmatched.length > 0) {
    const matchedRoles = new Set(withRoles.filter((p) => p.role).map((p) => p.role));
    if (matchedRoles.size === 1) {
      const knownRole = [...matchedRoles][0];
      const otherRole = knownRole === rules.roleOneLabel ? rules.roleTwoLabel : rules.roleOneLabel;
      withRoles = withRoles.map((p) => (p.role ? p : { ...p, role: otherRole }));
    }
  }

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
