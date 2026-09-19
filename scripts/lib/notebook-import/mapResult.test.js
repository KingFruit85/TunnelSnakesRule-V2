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
