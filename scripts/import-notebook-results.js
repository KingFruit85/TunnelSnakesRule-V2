const fs = require('fs');
const path = require('path');
const { Client } = require('@neondatabase/serverless');
const { v4: uuidv4 } = require('uuid');
const { findBestMatch } = require('./lib/notebook-import/nameMatch');
const { mapPlayToResultRows } = require('./lib/notebook-import/mapResult');

const EXTRACTS_DIR = path.join(__dirname, '..', 'data', 'notebook-extracts');
const MARKER_PATH = path.join(EXTRACTS_DIR, '.imported.json');
const REVIEW_QUEUE_PATH = path.join(EXTRACTS_DIR, '.review-queue.json');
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
    .filter((f) => f.endsWith('.json') && f !== '.imported.json' && f !== '.review-queue.json')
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

function loadExistingReviewQueue() {
  return fs.existsSync(REVIEW_QUEUE_PATH) ? JSON.parse(fs.readFileSync(REVIEW_QUEUE_PATH, 'utf8')) : [];
}

// Regenerates the review queue from this run's skip list, but preserves
// dismissed/resolvedGameId for any entry (matched by importKey) that's
// still skipped on this run - an entry that's no longer in `skipped` was
// actually fixed and is correctly dropped; one that's still skipped keeps
// whatever the reviewer already decided about it last time.
function writeReviewQueue(skipped, clubId) {
  const existing = loadExistingReviewQueue();
  const existingByKey = new Map(existing.map((item) => [item.importKey, item]));

  const merged = skipped.map((s) => {
    const prior = existingByKey.get(s.entry.importKey);
    return {
      importKey: s.entry.importKey,
      clubId,
      sourceFile: s.entry.sourceFile,
      dateRaw: s.entry.dateRaw,
      dateIso: s.entry.dateIso,
      gameNameRaw: s.entry.gameNameRaw,
      variantNotes: s.entry.variantNotes ?? null,
      formatType: s.entry.formatType,
      participants: s.entry.participants,
      reason: s.reason,
      detail: s.detail ?? null,
      resolvedGameId: prior?.resolvedGameId ?? null,
      dismissed: prior?.dismissed ?? false,
    };
  });

  fs.writeFileSync(REVIEW_QUEUE_PATH, JSON.stringify(merged, null, 2));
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
async function resolvePlayer(client, cache, rawName, dryRun) {
  const existing = findBestMatch(rawName, cache.players, MATCH_THRESHOLD);
  if (existing) return existing.id;

  if (dryRun) {
    return uuidv4();
  }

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

  let importedCount = 0;
  let alreadyImported = 0;
  const skipped = [];

  try {
    const cache = {
      players: await loadPlayers(client),
      games: await loadGames(client),
      sessions: new Map(),
    };

    for (const entry of entries) {
      if (imported[entry.importKey]) {
        alreadyImported++;
        continue;
      }

      try {
        const game = resolveGame(cache, entry.gameNameRaw);
        if (!game) {
          skipped.push({ reason: 'unmatched_game', entry });
          continue;
        }

        const rules = await resolveEffectiveRules(client, clubId, game.id);

        const participants = [];
        for (const p of entry.participants) {
          const playerId = await resolvePlayer(client, cache, p.nameRaw, dryRun);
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

        await client.query('BEGIN');
        try {
          await client.query(`INSERT INTO plays (id, session_id, game_id, notes) VALUES ($1, $2, $3, $4)`, [
            playId,
            sessionId,
            game.id,
            entry.variantNotes ?? null,
          ]);
          await writeResultRows(client, playId, mapped);
          await client.query('COMMIT');
        } catch (writeErr) {
          await client.query('ROLLBACK');
          throw writeErr;
        }

        imported[entry.importKey] = playId;
        fs.writeFileSync(MARKER_PATH, JSON.stringify(imported, null, 2));
        importedCount++;
        console.log(`Imported "${entry.gameNameRaw}" (${entry.dateIso})`);
      } catch (err) {
        skipped.push({ reason: 'processing_error', entry, detail: err.message });
      }
    }
  } finally {
    await client.end();
  }

  writeReviewQueue(skipped, clubId);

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
