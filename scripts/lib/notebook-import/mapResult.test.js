"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mapPlayToResultRows } = require("./mapResult");

test("leaderboard: extracts numeric scores from score-formatted entries", () => {
  const rules = { winCondition: "leaderboard", scoringDirection: "high" };
  const entry = {
    formatType: "score",
    participants: [
      { playerId: "p1", resultRaw: "87" },
      { playerId: "p2", resultRaw: "0 points" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.equal(result.table, "leaderboardResults");
  assert.deepEqual(result.rows, [
    { playerId: "p1", score: 87 },
    { playerId: "p2", score: 0 },
  ]);
});

test("leaderboard: rounds a half-point score to fit the integer column", () => {
  // Real case: Glass Road, 18th April 2023, recorded a score of "17.5".
  const rules = { winCondition: "leaderboard", scoringDirection: "high" };
  const entry = {
    formatType: "score",
    participants: [{ playerId: "p1", resultRaw: "17.5" }],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows, [{ playerId: "p1", score: 18 }]);
});

test("leaderboard: rejects a rank-only entry rather than mis-scoring it", () => {
  const rules = { winCondition: "leaderboard", scoringDirection: "low" };
  const entry = {
    formatType: "rank",
    participants: [{ playerId: "p1", resultRaw: "1st" }],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, false);
  assert.match(result.reason, /formatType/);
});

test('single_winner: the one "winner"-tagged participant wins, rest lose', () => {
  const rules = { winCondition: "single_winner" };
  const entry = {
    formatType: "unclear",
    participants: [
      { playerId: "p1", resultRaw: "Winner" },
      { playerId: "p2", resultRaw: "(no individual result written)" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.equal(result.table, "outcomeResults");
  assert.deepEqual(result.rows, [
    { playerId: "p1", won: true },
    { playerId: "p2", won: false },
  ]);
});

test("single_winner: a game marked with a loser instead of a winner is skipped, not guessed", () => {
  // Real case: Kakerlaken Poker is catalogued single_winner, but the
  // notebook records "loser" next to one player and nothing for the rest.
  const rules = { winCondition: "single_winner" };
  const entry = {
    formatType: "unclear",
    participants: [
      { playerId: "p1", resultRaw: "(no individual result written)" },
      { playerId: "p2", resultRaw: "loser" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, false);
  assert.match(result.reason, /winner/);
});

test('single_winner: falls back to rank when no "winner" keyword is present', () => {
  // Real case: Coup, 12th Nov 2023 - recorded as a full ranking ("1st"
  // through "6th") rather than a "winner" tag.
  const rules = { winCondition: "single_winner" };
  const entry = {
    formatType: "rank",
    participants: [
      { playerId: "p1", resultRaw: "3rd" },
      { playerId: "p2", resultRaw: "1st" },
      { playerId: "p3", resultRaw: "2nd" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows, [
    { playerId: "p1", won: false },
    { playerId: "p2", won: true },
    { playerId: "p3", won: false },
  ]);
});

test('single_winner: an explicit "winner" keyword still takes priority over rank when both are present', () => {
  const rules = { winCondition: "single_winner" };
  const entry = {
    formatType: "unclear",
    participants: [
      { playerId: "p1", resultRaw: "1st" },
      { playerId: "p2", resultRaw: "Winner" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows, [
    { playerId: "p1", won: false },
    { playerId: "p2", won: true },
  ]);
});

test("single_loser: rank fallback does not apply (no last-place notion), still requires a loser keyword", () => {
  const rules = { winCondition: "single_loser" };
  const entry = {
    formatType: "rank",
    participants: [
      { playerId: "p1", resultRaw: "1st" },
      { playerId: "p2", resultRaw: "2nd" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, false);
  assert.match(result.reason, /loser/);
});

test("team_based: derives the single winning team from a win keyword", () => {
  const rules = { winCondition: "team_based" };
  const entry = {
    formatType: "team_win_loss",
    participants: [
      { playerId: "p1", resultRaw: "German win", team: "German" },
      { playerId: "p2", resultRaw: "German win", team: "German" },
      { playerId: "p3", resultRaw: "Sniper loss", team: "Sniper" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.equal(result.table, "teamResults");
  assert.deepEqual(result.rows, [
    { playerId: "p1", team: "German", won: true },
    { playerId: "p2", team: "German", won: true },
    { playerId: "p3", team: "Sniper", won: false },
  ]);
});

test("team_scored: winning team is derived from summed scores, not a keyword", () => {
  const rules = { winCondition: "team_scored", scoringDirection: "high" };
  const entry = {
    formatType: "score",
    participants: [
      { playerId: "p1", resultRaw: "10", team: "Red" },
      { playerId: "p2", resultRaw: "20", team: "Red" },
      { playerId: "p3", resultRaw: "25", team: "Blue" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.equal(result.table, "teamResults");
  assert.deepEqual(result.rows, [
    { playerId: "p1", team: "Red", score: 10, won: true },
    { playerId: "p2", team: "Red", score: 20, won: true },
    { playerId: "p3", team: "Blue", score: 25, won: false },
  ]);
});

test("team_scored: infers teams from matching scores when no team field is recorded", () => {
  // Real case: Monikers, 3rd Oct 2023 - the notebook repeats the same
  // shared score for every teammate instead of labelling teams, and that
  // repeated number IS the team's total (not a per-member contribution to
  // sum - three players each showing "94" is a team score of 94, not 282).
  const rules = { winCondition: "team_scored", scoringDirection: "high" };
  const entry = {
    formatType: "score",
    participants: [
      { playerId: "p1", resultRaw: "94" },
      { playerId: "p2", resultRaw: "84" },
      { playerId: "p3", resultRaw: "84" },
      { playerId: "p4", resultRaw: "94" },
      { playerId: "p5", resultRaw: "84" },
      { playerId: "p6", resultRaw: "94" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.equal(result.table, "teamResults");
  assert.deepEqual(result.rows, [
    { playerId: "p1", team: "Team 94", score: 94, won: true },
    { playerId: "p2", team: "Team 84", score: 84, won: false },
    { playerId: "p3", team: "Team 84", score: 84, won: false },
    { playerId: "p4", team: "Team 94", score: 94, won: true },
    { playerId: "p5", team: "Team 84", score: 84, won: false },
    { playerId: "p6", team: "Team 94", score: 94, won: true },
  ]);
});

test("team_scored: an inferred team can win on its shared score even with fewer members than the other team", () => {
  // Real case: Moniters, 22nd Aug 2023 - the 3-person "86 - Win" team beats
  // the 4-person "79" team; summing would wrongly favour the larger team.
  const rules = { winCondition: "team_scored", scoringDirection: "high" };
  const entry = {
    formatType: "score",
    participants: [
      { playerId: "p1", resultRaw: "79" },
      { playerId: "p2", resultRaw: "86 - Win" },
      { playerId: "p3", resultRaw: "86 - Win" },
      { playerId: "p4", resultRaw: "79" },
      { playerId: "p5", resultRaw: "79" },
      { playerId: "p6", resultRaw: "79" },
      { playerId: "p7", resultRaw: "86 - Win" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.rows.map((r) => r.won),
    [false, true, true, false, false, false, true]
  );
});

test("team_scored: skips rather than declaring everyone a winner when every participant shares the same score", () => {
  const rules = { winCondition: "team_scored", scoringDirection: "high" };
  const entry = {
    formatType: "score",
    participants: [
      { playerId: "p1", resultRaw: "80" },
      { playerId: "p2", resultRaw: "80" },
      { playerId: "p3", resultRaw: "80" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, false);
  assert.match(result.reason, /separate teams/);
});

test("team_scored: still requires a numeric score from every participant when teams are inferred", () => {
  const rules = { winCondition: "team_scored", scoringDirection: "high" };
  const entry = {
    formatType: "score",
    participants: [
      { playerId: "p1", resultRaw: "(no individual result written)" },
      { playerId: "p2", resultRaw: "(no individual result written)" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, false);
  assert.match(result.reason, /numeric score/);
});

test("hidden_traitor: traitor Dead means the other role won", () => {
  // Real case: Betrayal at House on the Hill, 14th March 2023 page.
  const rules = { winCondition: "hidden_traitor", roleOneLabel: "Heroes", roleTwoLabel: "Traitor", neitherLabel: "Draw" };
  const entry = {
    formatType: "role_outcome",
    participants: [
      { playerId: "p1", resultRaw: "Hero - Dead" },
      { playerId: "p2", resultRaw: "Hero - Survived" },
      { playerId: "p3", resultRaw: "Betrager - Dead" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.equal(result.table, "teamResults");
  assert.deepEqual(result.rows, [
    { playerId: "p1", team: "Heroes", won: true },
    { playerId: "p2", team: "Heroes", won: true },
    { playerId: "p3", team: "Traitor", won: false },
  ]);
});

test("hidden_traitor: skips when no traitor-role participant can be identified", () => {
  const rules = { winCondition: "hidden_traitor", roleOneLabel: "Heroes", roleTwoLabel: "Traitor", neitherLabel: "Draw" };
  const entry = {
    formatType: "role_outcome",
    participants: [
      { playerId: "p1", resultRaw: "Hero - Dead" },
      { playerId: "p2", resultRaw: "Hero - Survived" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, false);
  assert.match(result.reason, /Traitor/);
});

test("hidden_traitor: supports multiple minority-role participants, inferring the winner from the majority side when the minority side's outcome wasn't recorded", () => {
  // Real case: Escape the Aliens in Outer Space, 24th January 2023 page -
  // the notebook only records the (minority) Human side's escaped/killed
  // outcome; every Alien is a bare label with no individual outcome.
  const rules = { winCondition: "hidden_traitor", roleOneLabel: "Human", roleTwoLabel: "Alien", neitherLabel: "Draw" };
  const entry = {
    formatType: "role_outcome",
    participants: [
      { playerId: "p1", resultRaw: "Human - Escaped" },
      { playerId: "p2", resultRaw: "Human - killed" },
      { playerId: "p3", resultRaw: "Alien" },
      { playerId: "p4", resultRaw: "Alien" },
      { playerId: "p5", resultRaw: "Alien" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.equal(result.table, "teamResults");
  assert.deepEqual(result.rows, [
    { playerId: "p1", team: "Human", won: true },
    { playerId: "p2", team: "Human", won: true },
    { playerId: "p3", team: "Alien", won: false },
    { playerId: "p4", team: "Alien", won: false },
    { playerId: "p5", team: "Alien", won: false },
  ]);
});

test("hidden_traitor: infers the minority side won when the majority side is entirely eliminated and the minority's own outcome wasn't recorded", () => {
  const rules = { winCondition: "hidden_traitor", roleOneLabel: "Human", roleTwoLabel: "Alien", neitherLabel: "Draw" };
  const entry = {
    formatType: "role_outcome",
    participants: [
      { playerId: "p1", resultRaw: "Human - killed" },
      { playerId: "p2", resultRaw: "Human - killed" },
      { playerId: "p3", resultRaw: "Alien" },
      { playerId: "p4", resultRaw: "Alien" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows, [
    { playerId: "p1", team: "Human", won: false },
    { playerId: "p2", team: "Human", won: false },
    { playerId: "p3", team: "Alien", won: true },
    { playerId: "p4", team: "Alien", won: true },
  ]);
});

test('hidden_traitor: a "loss" keyword (not just "dead") eliminates a role group', () => {
  // The real Betrayal at House on the Hill, 20th Nov 2023 entry needs this
  // AND the separate blank-participant inference below (its non-traitor
  // participants are "(no individual result written)", not a bare role
  // label) - see the "defaults to the complementary role" test further down.
  const rules = { winCondition: "hidden_traitor", roleOneLabel: "Heroes", roleTwoLabel: "Traitor", neitherLabel: "Draw" };
  const entry = {
    formatType: "role_outcome",
    participants: [
      { playerId: "p1", resultRaw: "Heroes" },
      { playerId: "p2", resultRaw: "Heroes" },
      { playerId: "p3", resultRaw: "Traitor - loss" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows, [
    { playerId: "p1", team: "Heroes", won: true },
    { playerId: "p2", team: "Heroes", won: true },
    { playerId: "p3", team: "Traitor", won: false },
  ]);
});

test('hidden_traitor: "win"/"loss" wording resolves the winning side directly, per role group', () => {
  // Real case: Avalon (The Resistance), 3rd Oct 2023 - recorded as
  // "Good - win" / "Evil - loss" per player rather than a life/death signal.
  const rules = { winCondition: "hidden_traitor", roleOneLabel: "Good", roleTwoLabel: "Evil", neitherLabel: "Draw" };
  const entry = {
    formatType: "role_outcome",
    participants: [
      { playerId: "p1", resultRaw: "Good - win" },
      { playerId: "p2", resultRaw: "Good - win" },
      { playerId: "p3", resultRaw: "Evil - loss" },
      { playerId: "p4", resultRaw: "Evil - loss" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows, [
    { playerId: "p1", team: "Good", won: true },
    { playerId: "p2", team: "Good", won: true },
    { playerId: "p3", team: "Evil", won: false },
    { playerId: "p4", team: "Evil", won: false },
  ]);
});

test('hidden_traitor: "Spy" is recognized as a synonym for the Evil role label', () => {
  // Real case: Avalon, 30th May 2023 - the Assassin is recorded as "Spy"
  // rather than "Evil" ("Spy - win (stabbed Merlin)").
  const rules = { winCondition: "hidden_traitor", roleOneLabel: "Good", roleTwoLabel: "Evil", neitherLabel: "Draw" };
  const entry = {
    formatType: "role_outcome",
    participants: [
      { playerId: "p1", resultRaw: "Good" },
      { playerId: "p2", resultRaw: "Good" },
      { playerId: "p3", resultRaw: "Spy - win (stabbed Merlin)" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows, [
    { playerId: "p1", team: "Good", won: false },
    { playerId: "p2", team: "Good", won: false },
    { playerId: "p3", team: "Evil", won: true },
  ]);
});

test('hidden_traitor: "German" is recognized as a synonym for the Defender role label', () => {
  // Real case: Sniper Elite, 7th Feb 2023 - the non-Sniper side is
  // sometimes recorded as "German" instead of "Defender".
  const rules = { winCondition: "hidden_traitor", roleOneLabel: "Defender", roleTwoLabel: "Sniper", neitherLabel: "Draw" };
  const entry = {
    formatType: "role_outcome",
    participants: [
      { playerId: "p1", resultRaw: "German win" },
      { playerId: "p2", resultRaw: "German win" },
      { playerId: "p3", resultRaw: "Sniper" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows, [
    { playerId: "p1", team: "Defender", won: true },
    { playerId: "p2", team: "Defender", won: true },
    { playerId: "p3", team: "Sniper", won: false },
  ]);
});

test("hidden_traitor: participants with no role text at all default to the complementary role when every identified participant shares one role", () => {
  // Real case: Betrayal at House on the Hill, 20th Nov 2023 - only the
  // traitor is written down at all ("Traitor - loss"); the other five are
  // "(no individual result written)" with no role hint whatsoever.
  const rules = { winCondition: "hidden_traitor", roleOneLabel: "Heroes", roleTwoLabel: "Traitor", neitherLabel: "Draw" };
  const entry = {
    formatType: "role_outcome",
    participants: [
      { playerId: "p1", resultRaw: "(no individual result written)" },
      { playerId: "p2", resultRaw: "(no individual result written)" },
      { playerId: "p3", resultRaw: "(no individual result written)" },
      { playerId: "p4", resultRaw: "(no individual result written)" },
      { playerId: "p5", resultRaw: "Traitor - loss" },
      { playerId: "p6", resultRaw: "(no individual result written)" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows, [
    { playerId: "p1", team: "Heroes", won: true },
    { playerId: "p2", team: "Heroes", won: true },
    { playerId: "p3", team: "Heroes", won: true },
    { playerId: "p4", team: "Heroes", won: true },
    { playerId: "p5", team: "Traitor", won: false },
    { playerId: "p6", team: "Heroes", won: true },
  ]);
});

test("hidden_traitor: does not default blank participants to a role when identified participants already span both roles", () => {
  const rules = { winCondition: "hidden_traitor", roleOneLabel: "Heroes", roleTwoLabel: "Traitor", neitherLabel: "Draw" };
  const entry = {
    formatType: "role_outcome",
    participants: [
      { playerId: "p1", resultRaw: "Hero - Survived" },
      { playerId: "p2", resultRaw: "Betrager - Dead" },
      { playerId: "p3", resultRaw: "" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, false);
  assert.match(result.reason, /Could not match/);
});

test("hidden_traitor: skips when neither side's outcome can be determined", () => {
  const rules = { winCondition: "hidden_traitor", roleOneLabel: "Human", roleTwoLabel: "Alien", neitherLabel: "Draw" };
  const entry = {
    formatType: "role_outcome",
    participants: [
      { playerId: "p1", resultRaw: "Human" },
      { playerId: "p2", resultRaw: "Alien" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, false);
  assert.match(result.reason, /determine/);
});

test("cooperative: shares one outcome across every participant", () => {
  const rules = { winCondition: "cooperative" };
  const entry = {
    formatType: "team_win_loss",
    participants: [
      { playerId: "p1", resultRaw: "Team win" },
      { playerId: "p2", resultRaw: "Team win" },
    ],
  };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, true);
  assert.equal(result.table, "outcomeResults");
  assert.deepEqual(result.rows, [
    { playerId: "p1", won: true },
    { playerId: "p2", won: true },
  ]);
});

test("cooperative: skips when there is no participant list to attach the outcome to", () => {
  // Real case: "The Mind" / "Massive Sailure (Level 3)" on the 3rd January
  // 2023 page has no names written under it.
  const rules = { winCondition: "cooperative" };
  const entry = { formatType: "unclear", participants: [] };
  const result = mapPlayToResultRows(rules, entry);
  assert.equal(result.ok, false);
  assert.match(result.reason, /participant/);
});
