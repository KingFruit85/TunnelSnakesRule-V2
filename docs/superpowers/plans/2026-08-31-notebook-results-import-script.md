# Notebook Results Import Script Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `scripts/import-notebook-results.js`, a repeatable Node script that reads `data/notebook-extracts/*.json` (extracted notebook photo data) and writes real `sessions`/`plays`/result rows to the database, matching players/games by name and mapping each entry's raw text into the correct result-table shape for its game's actual win condition.

**Architecture:** Two pure, unit-tested logic modules (`scripts/lib/notebook-import/nameMatch.js` for fuzzy name matching, `scripts/lib/notebook-import/mapResult.js` for win-condition-aware result mapping) consumed by one orchestration script that owns all I/O (reading JSON files, querying/writing Postgres, an idempotency marker file). This mirrors the existing `scripts/import-games.js` convention (plain Node/CommonJS, raw `@neondatabase/serverless` client, no Drizzle, no new dependencies) while pulling the genuinely new/complex logic into testable units, since this script's matching and mapping rules are significantly more involved than `import-games.js`'s CSV validation.

**Tech Stack:** Plain Node.js (CommonJS), `@neondatabase/serverless`, `uuid`, Node's built-in test runner (`node --test` — no new dependency; confirmed available on the project's Node 26 runtime).

**Spec:** `docs/superpowers/specs/2026-08-31-notebook-results-import-design.md` (Part 1).

---

### Task 1: Name similarity matching

**Files:**
- Create: `scripts/lib/notebook-import/nameMatch.js`
- Test: `scripts/lib/notebook-import/nameMatch.test.js`

- [x] **Step 1: Write the failing tests**

```js
// scripts/lib/notebook-import/nameMatch.test.js
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { normalizeName, similarity, findBestMatch } = require("./nameMatch");

test("normalizeName trims, lowercases, and collapses whitespace", () => {
  assert.equal(normalizeName("  Chris   Webb "), "chris webb");
});

test("similarity is 1 for identical (case/whitespace-insensitive) names", () => {
  assert.equal(similarity("Chris Webb", "chris webb"), 1);
});

test("similarity is high for a near-miss spelling", () => {
  // "Dominick" vs "Dominich" - one substitution out of 8 characters.
  const score = similarity("Dominick", "Dominich");
  assert.ok(score > 0.85, `expected > 0.85, got ${score}`);
});

test("similarity is low for unrelated names", () => {
  const score = similarity("Chris Webb", "Paige");
  assert.ok(score < 0.3, `expected < 0.3, got ${score}`);
});

test("findBestMatch returns the closest candidate above the threshold", () => {
  const candidates = [
    { id: "1", name: "Dominick" },
    { id: "2", name: "Paige" },
  ];
  const match = findBestMatch("Dominich", candidates, 0.8);
  assert.equal(match.id, "1");
});

test("findBestMatch returns null when nothing clears the threshold", () => {
  const candidates = [{ id: "1", name: "Paige" }];
  assert.equal(findBestMatch("Dominick", candidates, 0.8), null);
});

test("findBestMatch returns null for an empty candidate list", () => {
  assert.equal(findBestMatch("Dominick", [], 0.8), null);
});

test("findBestMatch matches misspelled game titles above the threshold", () => {
  const candidates = [
    { id: "g1", name: "Quacks of Quedlinburg" },
    { id: "g2", name: "Regenwurmer (Heckmeck)" },
  ];
  // Real extracted spelling from the notebook photos.
  const match = findBestMatch("Qvacks of Qvallinburg", candidates, 0.75);
  assert.equal(match.id, "g1");
});
```

- [x] **Step 2: Run the tests to verify they fail**

Run: `node --test scripts/lib/notebook-import/nameMatch.test.js`
Expected: FAIL — `Cannot find module './nameMatch'`

- [x] **Step 3: Write the implementation**

```js
// scripts/lib/notebook-import/nameMatch.js
"use strict";

function normalizeName(name) {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

// Standard Levenshtein edit distance between two strings.
function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

// 1.0 = identical after normalization, 0.0 = completely different.
function similarity(a, b) {
  const normA = normalizeName(a);
  const normB = normalizeName(b);
  if (normA === normB) return 1;
  const maxLen = Math.max(normA.length, normB.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(normA, normB) / maxLen;
}

// candidates: array of { id, name, ... }. Returns the candidate with the
// highest similarity to rawName, or null if the best score is below
// threshold (default 0.8) or candidates is empty.
function findBestMatch(rawName, candidates, threshold = 0.8) {
  let best = null;
  let bestScore = -1;
  for (const candidate of candidates) {
    const score = similarity(rawName, candidate.name);
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best && bestScore >= threshold ? best : null;
}

module.exports = { normalizeName, levenshtein, similarity, findBestMatch };
```

- [x] **Step 4: Run the tests to verify they pass**

Run: `node --test scripts/lib/notebook-import/nameMatch.test.js`
Expected: PASS — all 8 tests green.

- [x] **Step 5: Commit**

```bash
git add scripts/lib/notebook-import/nameMatch.js scripts/lib/notebook-import/nameMatch.test.js
git commit -m "feat: add name similarity matching for notebook import"
```

---

### Task 2: Win-condition-aware result mapping

**Files:**
- Create: `scripts/lib/notebook-import/mapResult.js`
- Test: `scripts/lib/notebook-import/mapResult.test.js`

This is the core logic from the design spec's mapping table. Input `entry` is `{ formatType, participants }` where each participant is `{ playerId, resultRaw, team? }` (already matched to a real player id — matching happens in Task 3, not here). Output is `{ ok: true, table, rows }` or `{ ok: false, reason }`; nothing here touches a database.

- [x] **Step 1: Write the failing tests**

```js
// scripts/lib/notebook-import/mapResult.test.js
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
```

- [x] **Step 2: Run the tests to verify they fail**

Run: `node --test scripts/lib/notebook-import/mapResult.test.js`
Expected: FAIL — `Cannot find module './mapResult'`

- [x] **Step 3: Write the implementation**

```js
// scripts/lib/notebook-import/mapResult.js
"use strict";

const WINNER_RE = /winner|-\s*win\b|\bwin\b/i;
const LOSER_RE = /loser|\bloss\b|\blose\b/i;
const DEAD_RE = /dead/i;
const SURVIVED_RE = /survived|alive/i;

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

function mapHiddenTraitor(rules, entry) {
  const withRoles = entry.participants.map((p) => ({ ...p, role: roleFor(p.resultRaw, rules) }));
  if (withRoles.some((p) => !p.role)) {
    return { ok: false, reason: "Could not match every participant's result to a known role label" };
  }
  const traitors = withRoles.filter((p) => p.role === rules.roleTwoLabel);
  if (traitors.length !== 1) {
    return { ok: false, reason: `Expected exactly one ${rules.roleTwoLabel} participant, found ${traitors.length}` };
  }
  const traitor = traitors[0];
  let winningRole;
  if (DEAD_RE.test(traitor.resultRaw)) {
    winningRole = rules.roleOneLabel;
  } else if (SURVIVED_RE.test(traitor.resultRaw)) {
    winningRole = rules.roleTwoLabel;
  } else {
    return { ok: false, reason: `Could not tell whether the ${rules.roleTwoLabel} survived from "${traitor.resultRaw}"` };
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
```

- [x] **Step 4: Run the tests to verify they pass**

Run: `node --test scripts/lib/notebook-import/mapResult.test.js`
Expected: PASS — all 10 tests green.

- [x] **Step 5: Commit**

```bash
git add scripts/lib/notebook-import/mapResult.js scripts/lib/notebook-import/mapResult.test.js
git commit -m "feat: add win-condition-aware result mapping for notebook import"
```

---

### Task 3: Orchestration script

**Files:**
- Create: `scripts/import-notebook-results.js`
- Modify: `package.json:9-20` (add an `import:notebook-results` script entry)

This is I/O-heavy (file reads, live Postgres queries) in the same style as `scripts/import-games.js` — no unit tests, verified manually against a real database in Task 4, matching this codebase's existing convention for scripts of this kind.

- [x] **Step 1: Write the script**

```js
// scripts/import-notebook-results.js
const fs = require('fs');
const path = require('path');
const { Client } = require('@neondatabase/serverless');
const { v4: uuidv4 } = require('uuid');
const { findBestMatch } = require('./lib/notebook-import/nameMatch');
const { mapPlayToResultRows } = require('./lib/notebook-import/mapResult');

const EXTRACTS_DIR = path.join(__dirname, '..', 'data', 'notebook-extracts');
const MARKER_PATH = path.join(EXTRACTS_DIR, '.imported.json');
const MATCH_THRESHOLD = 0.8;

function parseArgs(argv) {
  const args = argv.filter((a) => !a.startsWith('dotenv_config_'));
  const clubIndex = args.indexOf('--club');
  const clubId = clubIndex !== -1 ? args[clubIndex + 1] : null;
  const dryRun = args.includes('--dry-run');
  return { clubId, dryRun };
}

function loadExtracts() {
  const files = fs
    .readdirSync(EXTRACTS_DIR)
    .filter((f) => f.endsWith('.json') && f !== '.imported.json')
    .sort();

  const entries = [];
  for (const file of files) {
    const plays = JSON.parse(fs.readFileSync(path.join(EXTRACTS_DIR, file), 'utf8'));
    plays.forEach((play, index) => {
      entries.push({ ...play, importKey: `${file}#${index}` });
    });
  }
  return entries;
}

function loadMarker() {
  return fs.existsSync(MARKER_PATH) ? JSON.parse(fs.readFileSync(MARKER_PATH, 'utf8')) : {};
}

async function loadPlayers(client) {
  const { rows } = await client.query(`SELECT id, name FROM players`);
  return rows;
}

async function loadGames(client) {
  const { rows } = await client.query(`SELECT id, name FROM games`);
  return rows;
}

// Auto-creates a new player when nothing matches confidently, and adds it
// to the in-memory cache so later entries in the same run (possibly from a
// different source photo) match the newly created row instead of creating
// a second duplicate.
async function resolvePlayer(client, cache, rawName) {
  const existing = findBestMatch(rawName, cache.players, MATCH_THRESHOLD);
  if (existing) return existing.id;

  const id = uuidv4();
  await client.query(`INSERT INTO players (id, external_id, name) VALUES ($1, $2, $3)`, [
    id,
    uuidv4(),
    rawName,
  ]);
  cache.players.push({ id, name: rawName });
  return id;
}

// Unlike players, games are never auto-created - an invented win_condition
// would corrupt the play's meaning. Returns null on no confident match.
function resolveGame(cache, rawName) {
  return findBestMatch(rawName, cache.games, MATCH_THRESHOLD);
}

async function resolveEffectiveRules(client, clubId, gameId) {
  const cols = `win_condition AS "winCondition", scoring_direction AS "scoringDirection",
                role_one_label AS "roleOneLabel", role_two_label AS "roleTwoLabel", neither_label AS "neitherLabel"`;

  const { rows: variantRows } = await client.query(
    `SELECT ${cols} FROM club_game_variants WHERE club_id = $1 AND game_id = $2`,
    [clubId, gameId]
  );
  if (variantRows.length > 0) return variantRows[0];

  const { rows: gameRows } = await client.query(`SELECT ${cols} FROM games WHERE id = $1`, [gameId]);
  return gameRows[0];
}

async function resolveSession(client, cache, clubId, dateIso) {
  if (cache.sessions.has(dateIso)) return cache.sessions.get(dateIso);

  const { rows } = await client.query(
    `SELECT id FROM sessions WHERE club_id = $1 AND date::date = $2::date`,
    [clubId, dateIso]
  );

  let sessionId;
  if (rows.length > 0) {
    sessionId = rows[0].id;
  } else {
    sessionId = uuidv4();
    await client.query(
      `INSERT INTO sessions (id, club_id, name, date, active, notes) VALUES ($1, $2, $3, $4, $5, $6)`,
      [sessionId, clubId, `Game night — ${dateIso}`, dateIso, false, null]
    );
  }
  cache.sessions.set(dateIso, sessionId);
  return sessionId;
}

// mapped.table is always one of the three literal strings mapResult.js's
// own switch statement can return - never derived from file content or
// user input - so building the query with it here carries no injection risk.
const RESULT_TABLES = {
  leaderboardResults: {
    name: 'leaderboard_results',
    cols: ['play_id', 'player_id', 'score'],
    values: (playId, r) => [playId, r.playerId, r.score],
  },
  teamResults: {
    name: 'team_results',
    cols: ['play_id', 'player_id', 'team', 'score', 'won'],
    values: (playId, r) => [playId, r.playerId, r.team, r.score ?? null, r.won],
  },
  outcomeResults: {
    name: 'outcome_results',
    cols: ['play_id', 'player_id', 'won'],
    values: (playId, r) => [playId, r.playerId, r.won],
  },
};

async function writeResultRows(client, playId, mapped) {
  const table = RESULT_TABLES[mapped.table];
  for (const row of mapped.rows) {
    const values = table.values(playId, row);
    const placeholders = values.map((_, i) => `$${i + 1}`).join(', ');
    await client.query(`INSERT INTO ${table.name} (${table.cols.join(', ')}) VALUES (${placeholders})`, values);
  }
}

async function main() {
  const { clubId, dryRun } = parseArgs(process.argv.slice(2));
  if (!clubId) {
    console.error('Usage: import-notebook-results.js --club <clubId> [--dry-run]');
    process.exit(1);
  }

  const entries = loadExtracts();
  const imported = loadMarker();

  const client = new Client(process.env.STORAGE_DATABASE_URL_UNPOOLED);
  await client.connect();

  const cache = {
    players: await loadPlayers(client),
    games: await loadGames(client),
    sessions: new Map(),
  };

  let importedCount = 0;
  let alreadyImported = 0;
  const skipped = [];

  try {
    for (const entry of entries) {
      if (imported[entry.importKey]) {
        alreadyImported++;
        continue;
      }

      const game = resolveGame(cache, entry.gameNameRaw);
      if (!game) {
        skipped.push({ reason: 'unmatched_game', entry });
        continue;
      }

      const rules = await resolveEffectiveRules(client, clubId, game.id);

      const participants = [];
      for (const p of entry.participants) {
        const playerId = await resolvePlayer(client, cache, p.nameRaw);
        participants.push({ playerId, resultRaw: p.resultRaw, team: p.team });
      }

      const mapped = mapPlayToResultRows(rules, { formatType: entry.formatType, participants });
      if (!mapped.ok) {
        skipped.push({ reason: 'ambiguous_outcome', entry, detail: mapped.reason });
        continue;
      }

      if (dryRun) {
        console.log(`[dry-run] Would import "${entry.gameNameRaw}" (${entry.dateIso}) -> ${mapped.table}`);
        importedCount++;
        continue;
      }

      const sessionId = await resolveSession(client, cache, clubId, entry.dateIso);
      const playId = uuidv4();
      await client.query(`INSERT INTO plays (id, session_id, game_id, notes) VALUES ($1, $2, $3, $4)`, [
        playId,
        sessionId,
        game.id,
        entry.variantNotes ?? null,
      ]);
      await writeResultRows(client, playId, mapped);

      imported[entry.importKey] = playId;
      importedCount++;
      console.log(`Imported "${entry.gameNameRaw}" (${entry.dateIso})`);
    }

    if (!dryRun) {
      fs.writeFileSync(MARKER_PATH, JSON.stringify(imported, null, 2));
    }
  } finally {
    await client.end();
  }

  console.log(
    `\nDone. Imported ${importedCount}, already-imported ${alreadyImported}, skipped ${skipped.length}.`
  );
  if (skipped.length > 0) {
    console.log('\nSkipped entries:');
    for (const s of skipped) {
      console.log(`  - [${s.reason}] "${s.entry.gameNameRaw}" (${s.entry.sourceFile}, ${s.entry.dateIso})${s.detail ? `: ${s.detail}` : ''}`);
    }
  }
}

main().catch((err) => {
  console.error('Import failed:', err);
  process.exit(1);
});
```

- [x] **Step 2: Add the npm script**

In `package.json`, add this entry alongside the existing `import:games` line (`package.json:15`):

```json
    "import:notebook-results": "node -r dotenv/config ./scripts/import-notebook-results.js dotenv_config_path=.env.local",
```

- [x] **Step 3: Commit**

```bash
git add scripts/import-notebook-results.js package.json
git commit -m "feat: add notebook results import script"
```

---

### Task 4: Manual verification against real data

No automated test covers live database writes here (matches `scripts/import-games.js`'s own precedent — this class of script is verified by running it). Needs `.env.local` configured with `STORAGE_DATABASE_URL_UNPOOLED` pointing at a real (ideally dev/scratch) database, and a real `clubId` from that database to pass as `--club`.

- [x] **Step 1: Ensure the games catalog is populated first**

Run: `npm run import:games`
Expected: Inserts/skips print for each row in `boardgames_import.csv`, ending with a `Done. Inserted X, skipped Y` line.

- [x] **Step 2: Dry-run the results import**

Run: `npm run import:notebook-results -- --club <real-club-id> --dry-run`
Expected: A `[dry-run] Would import ...` line per matchable entry, a final `Done. Imported X, already-imported 0, skipped Y.` line, and a `Skipped entries:` list. Cross-check the skipped list against the design spec's known gaps — entries for Red 7, Reef, Mysterium Park, The Agents, and the ambiguous "Massive Sailure"/Massive Darkness entry are expected to show up as `unmatched_game` until `boardgames_import.csv` is topped up and `npm run import:games` is re-run.

- [x] **Step 3: Run it for real**

Run: `npm run import:notebook-results -- --club <real-club-id>`
Expected: Same per-entry output as the dry run but with `Imported "..."` lines instead of `[dry-run]`, and a non-empty `data/notebook-extracts/.imported.json` afterward.

- [x] **Step 4: Spot-check in the app**

Start the dev server (`npm run dev`), sign in, open the club's sessions list, and confirm 2-3 of the imported plays (e.g. the 14th March 2023 session's Red 7/Skull/Betrayal at House on the Hill/Bohnanza plays) show the right players, scores, and winners against the source notebook photos in `import photos/`.

- [x] **Step 5: Confirm idempotency**

Run: `npm run import:notebook-results -- --club <real-club-id>` again, unchanged.
Expected: `Done. Imported 0, already-imported <same count as Step 3>, skipped <same count as Step 2>.` — no duplicate rows.

- [x] **Step 6: Commit the marker file update**

The `.imported.json` marker lives inside the gitignored `data/notebook-extracts/` directory, so there's nothing to commit from this task — this step is a no-op by design, confirming the marker stays local/gitignored rather than checked in.
