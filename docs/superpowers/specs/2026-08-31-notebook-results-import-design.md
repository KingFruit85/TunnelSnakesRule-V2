# Notebook Results Import & Historical-Record Editing — Design

## Context

`data/notebook-extracts/*.json` (gitignored) holds 11 files / 35 play entries, extracted from photographed notebook pages by a prior step (see `docs/superpowers/specs/` sibling entry if present, or the plan history). Each entry has the raw-as-written shape:

```
{
  sourceFile, dateRaw, dateIso, gameNameRaw, variantNotes,
  formatType: "score" | "rank" | "role_outcome" | "team_win_loss" | "unclear",
  participants: [{ nameRaw, resultRaw, team?, role?, illegible?, notes? }]
}
```

This document designs the next two steps:

1. Turning that JSON into real `sessions`/`plays`/result rows in the database.
2. Giving club owners a way to fix mistakes in historical records afterward — player names, game names, scores — since neither a rename nor a merge capability exists today for players or games (confirmed by code search: only `updateSessionNotes` and the full per-play edit form exist currently).

Decisions already made with the user before this design was written:

- **Matching automation**: auto-match player/game names and write immediately; don't build a manual pre-commit review UI. Fix mistakes afterward using the editing capability this same design adds.
- **Editing capability needed**: both **rename** (fix a typo on one record) and **merge** (combine two duplicate records, moving their plays over) — auto-matching will genuinely produce duplicates (e.g. the extracted data already has both "Dominick" and "Dominich").
- **Permissions**: club-owner-only, since `players` and `games` are global tables — a rename or merge touches every club using that record, not just one.

## Existing code this builds on (not duplicated)

- `src/db/schema.ts` — `games` (catalog + win-condition rules), `sessions` (club + date), `plays` (one row per game played), and three result tables (`leaderboardResults`, `teamResults`, `outcomeResults`) chosen by win condition.
- `src/app/lib/db/results-actions.ts` `writeResultRows()` — **the authoritative contract** for what each win condition needs written. Read in full during design review; the mapping section below matches it exactly:
  - `leaderboard` → `leaderboardResults.score` (number).
  - `team_based` → `teamResults.{team, won}`; `won` is `entry.team === winningTeam` (a single value for the whole play).
  - `team_scored` → `teamResults.{team, score, won}`; winning team is derived server-side from summed scores, not trusted from input.
  - `hidden_traitor` → **`teamResults.{team, won}`**, not `outcomeResults` — `team` holds the role label (`roleOneLabel`/`roleTwoLabel`/`neitherLabel`), `won` is `entry.team === winningRole`, a single role value for the whole play.
  - `cooperative` → `outcomeResults.won`, same boolean for every participant, from one play-level outcome value.
  - `single_winner`/`single_loser` → `outcomeResults.won` per participant, derived from one selected winner/loser id; every other checked participant gets the opposite boolean.
- `scripts/import-games.js` / `scripts/seed.js` — the established one-off-script convention this new script follows: plain Node/CommonJS, `-r dotenv/config` against `.env.local`, raw `@neondatabase/serverless` client (not the app's Drizzle client), hand-rolled logic rather than new dependencies.
- `boardgames_import.csv` + `npm run import:games` — the existing, separate pipeline that populates the `games` catalog. This design deliberately reuses it rather than teaching the new script to create games.
- `src/app/players/page.tsx` — existing global players list (rows are `{player, club}` pairs); natural home for a rename/merge affordance.
- `src/app/clubs/[clubId]/page.tsx` — currently shows only a games *count*, no per-game rows; a new list page is needed for a game rename/merge affordance.

## Part 1: `scripts/import-notebook-results.js`

### Inputs & invocation

`node -r dotenv/config scripts/import-notebook-results.js --club <clubId> [--dry-run]`

Reads every `data/notebook-extracts/*.json` file. `--club` is required (a single physical notebook maps to one club in this dataset). `--dry-run` runs matching and prints the report without writing — available for peace of mind, not the default gate (default is to auto-match and commit, per the user's explicit choice).

### Player matching

1. Normalize: trim, collapse whitespace, casefold.
2. Exact normalized match against existing `players.name` → use it.
3. Else, edit-distance similarity (hand-rolled Levenshtein or similar, no new dependency) against all existing names; above a threshold (e.g. normalized similarity ≥ 0.8) → use the best match.
4. Else → **auto-create** a new player row (`INSERT INTO players (id, externalId, name) VALUES (uuid, uuid, name)`, mirroring `addNewPlayer`'s placeholder-`externalId` pattern for accounts with no real login).

Auto-creation is acceptable here because a bare extra player row is low-risk and cheaply fixed later by rename/merge.

### Game matching

1. Same normalize → exact → similarity-threshold match against `games.name`.
2. Below threshold → **do not create**. Record the entry in the skip report as `unmatched_game` with the raw name and source file. A game's `winCondition`/`scoringDirection`/role labels can't be safely guessed, so this is a hard stop for that entry, not a guess.

Expected operational flow: run once, review the `unmatched_game` entries in the report, top up `boardgames_import.csv` for real gaps (confirmed missing today: Red 7, Reef, Mysterium Park, The Agents; "Massive Sailure"/Massive Darkness is ambiguous and likely needs a manual look at the source photo), rerun `npm run import:games`, then rerun this script — the marker file (below) means already-imported entries aren't touched again.

### Result mapping per resolved win condition

For each entry, once the game is matched, its real `winCondition` (via `resolveEffectiveRules`-equivalent lookup: check `clubGameVariants` for this club first, fall back to `games`) determines how `formatType`/`participants[].resultRaw` gets interpreted. Any case below that doesn't cleanly resolve is skipped and reported (`ambiguous_outcome`) rather than guessed:

| Win condition | Expected notebook shape | Mapping | Skip condition |
|---|---|---|---|
| `leaderboard` | `formatType: "score"` | Extract the leading number from `resultRaw` ("87", "0 points" → 87/0) → `leaderboardResults.score` | `formatType` is `"rank"` (no score written) for a scored game |
| `single_winner`/`single_loser` | `formatType: "score"` or `"unclear"` with a winner/loser keyword | Find the one participant whose `resultRaw` contains "winner"/"-winner" (for `single_winner`) or "loser"/"loss" (for `single_loser`); that one gets `won` accordingly, rest get the opposite | No keyword found, keyword found but wrong direction for this game's actual condition (e.g. game is `single_winner` but notebook marked a "loser" — real case: Kakerlaken Poker), or more than one match |
| `team_based` | `formatType: "team_win_loss"` | `team` field → `teamResults.team`; win/loss keyword in `resultRaw` → derive the play's single `winningTeam` value, then every participant's `won = (their team === winningTeam)` | No `team` field present, or a mix of teams with no discernible winner keyword |
| `team_scored` | `formatType: "score"` with a `team` field, or `"team_win_loss"` with scores | `team`/score → `teamResults.{team, score}`; `winningTeam` is derived by summing each team's scores and comparing per the game's `scoringDirection`, replicating `writeResultRows`'s logic in the script rather than reading a keyword | No `team` field present, or scores missing for a scored-team entry |
| `hidden_traitor` | `formatType: "role_outcome"` | Fuzzy-match each `resultRaw`'s role word to `roleOneLabel`/`roleTwoLabel` → `teamResults.team`. Infer the play's single `winningRole`: find the participant whose team is the traitor-style role, and flip based on their Dead/Survived outcome (traitor "Dead" → the other role wins; traitor "Survived" → traitor's role wins). Best-effort convention for elimination-style hidden-traitor games, not universal. | No clearly-identifiable traitor-role participant, or role words don't fuzzy-match either configured label |
| `cooperative` | `formatType: "team_win_loss"` or a page-level outcome with no roster | All participants get the same `won` from one shared outcome keyword ("win"/"loss") | No participant list at all for the entry (real case: "The Mind"/"Massive Sailure" have no names under them in the source photo) |

### Sessions & idempotency

- One `sessions` row per (`clubId`, `dateIso`); reused if one already exists for that club+date, else created.
- A marker file `data/notebook-extracts/.imported.json` maps `"<sourceFile>#<entryIndex>" → playId`, checked at the start of each run so re-running after a CSV top-up doesn't duplicate already-written plays.
- The final run prints a summary: counts of imported / skipped-unmatched-game / skipped-ambiguous-outcome, with enough detail (source file, raw game/player names) to act on each skip manually via the existing new-result form.

## Part 2: Rename + merge

### Server actions (new)

- `renamePlayer(playerId, name)` — `players`, owner-of-any-shared-club check (see Permissions below), simple `UPDATE`.
- `renameGame(gameId, name)` — `games`, same permission model.
- `mergePlayer(fromId, toId)` — reassigns `leaderboardResults`, `teamResults`, `outcomeResults`, and `clubMembers` rows from `fromId` to `toId`; deletes the `fromId` player row. If a reassignment would collide with an existing `(playId, playerId)` row already on `toId` (both players were recorded as participants in the same play — a genuine edge case, not expected but possible), that one row is left alone and reported rather than silently dropped or erroring the whole merge.
- `mergeGame(fromId, toId)` — reassigns `plays.gameId` and any `clubGameVariants` rows from `fromId` to `toId` (dropping a `fromId` variant if `toId` already has one for that club); deletes the `fromId` game row.

### Permissions

Both rename and merge require the caller to be the **owner of at least one club** that the record is associated with (reusing the existing `assertIsClubOwner`-style check from `players-actions.ts`) — not global-admin-only, since this app has no global-admin concept, but also not open to any member, since the record is global and the blast radius crosses clubs.

### UI

- `/players`: add an owner-scoped edit affordance per row (only rendered when the viewer owns that row's club) opening a small rename/merge control — rename is an inline text edit; merge is a search-and-pick (reusing the existing `Combobox` component already built for game selection in `ResultForm`) of another player to merge into, with a confirmation step showing both names and club memberships before committing.
- New `/clubs/[clubId]/games` page: currently the club page only shows a game *count* with an "Add game" link — no list of individual games exists. Add a list page mirroring the existing Members row pattern (`InitialSquare`/name/row), owner-scoped edit affordance identical in shape to the players one (rename inline, merge via `Combobox` search + confirm).

### Known risks

**Identity conflation (flagged, not solved by this design).** A merge could fold a real signed-in member's profile into an unrelated record, and the schema has no clean flag distinguishing "real Clerk-linked account" from "placeholder created by an import/add-player action" (`addNewPlayer` already assigns a throwaway `uuidv4()` `externalId` to placeholders, same shape as a real one). The confirmation step surfaces both sides' names and club memberships so a human can catch this, but there's no automated guard. Out of scope here; worth a follow-up if it ever causes a real incident.

**Cross-tenant authorization scope (closed during implementation, documented here for the record).** This is a distinct risk from the one above, not the same thing under a different name: `mergePlayer`'s data mutation (`reassignResultRows`, club-membership migration) touches a player's rows globally, not scoped to the requesting club, since `players`/results are global entities. An early implementation only checked that both merge targets were members of the requesting club, which meant a club owner could merge two players who *also* happened to share membership in a completely unrelated third club, silently moving that other club's results/membership without its owner ever being part of the request. A code-review pass caught this as exploitable in a way this design doc's original risk note above didn't actually cover (that note is about merging the wrong *person*, not about one club owner unilaterally mutating another club's data). Fixed by additionally requiring that neither merge target belongs to any club other than the requesting one — see `renamePlayer`/`mergePlayer` in `src/app/lib/db/players-actions.ts`. This does mean a true cross-club duplicate (the same real person, independently duplicated in multiple clubs) can't be merged in one action; that's an accepted, deliberate limitation given the alternative was a real authorization hole.

**Same class of gap, found again on the games side (also closed).** `games` itself is an intentionally global, shared catalog — any club owner renaming/merging the shared `games` row is the accepted tradeoff, not a bug, and doesn't need (or have) a `clubMembers`-style scope check the way players do. But `clubGameVariants` is genuinely per-club private data (a club's own override of a game's rules), and `mergeGame`'s original implementation migrated or deleted every `clubGameVariants` row for the source game regardless of which club it belonged to — so one club's merge could silently reassign or destroy an unrelated club's rule customization. Fixed the same way as the player case: reject the merge outright if the source game has a variant belonging to any club other than the requesting one. See `mergeGame` in `src/app/lib/db/games-actions.ts`.

## Testing / verification

- Run the import script against the real `data/notebook-extracts/` output with `--dry-run` first; confirm the match/skip report's counts and specifics make sense against the known content of the 11 source photos (cross-check a few entries against the JSON directly).
- Run for real (`--commit` is implicit / non-dry-run), confirm `sessions`/`plays`/result-table row counts match the report, and spot-check 2-3 written plays in the app UI against their source notebook photo.
- Re-run the script a second time with no changes; confirm the marker file prevents any duplicate inserts (row counts unchanged).
- Exercise rename and merge for both players and games as a non-owner (expect a permission error) and as the owning club's owner (expect success), including the merge collision case if it can be constructed in test data.

## Out of scope

- Session rename (only `updateSessionNotes` exists today; not requested).
- Automated detection of "real Clerk-linked" vs. placeholder players for merge safety.
- A full in-app review screen for import matches (explicitly declined in favor of auto-match + fix-after).
