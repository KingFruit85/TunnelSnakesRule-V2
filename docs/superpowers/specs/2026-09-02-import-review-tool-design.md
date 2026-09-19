# Notebook Import Review Tool — Design

## Context

The notebook import script (`scripts/import-notebook-results.js`) skips entries it can't confidently write — either the game name didn't match the catalog (`unmatched_game`) or the game matched but the written result didn't clearly map to a winner/score/team (`ambiguous_outcome`). Today that list only exists as console output from a `--dry-run`, re-derived by hand each time. With many more notebook pages still to scan, this needs to become a real, reusable tool: a local page to browse skipped entries (grouped by date, showing the raw extracted text so there's no need to go back to the source photo/PDF) and act on each one, without reinventing the app's existing result-entry UI.

Decisions made during brainstorming:
- **Local-only, not a production DB-backed feature.** The pending-review list lives in a local JSON file, not a new database table — this is a personal workflow tool for scanning/importing more notebooks, not a feature for other club members.
- **Reuse the existing "Add result" form**, don't build a second results-entry UI. The existing form has no URL-based pre-fill today, and adding it would mean touching shared, already-reviewed form code for marginal typing-savings — out of scope. The review tool's job is triage (show what's wrong, get you to the right screen), not data entry.
- **Unmatched games are handled inline**: search the existing catalog (in case it's a spelling issue) or jump to the existing "add game" page, then the entry behaves like any other once a game is attached.
- **No auto-detection of "fixed."** You dismiss/mark an entry yourself after using the real add-result form.

## Design

### Review queue file

`scripts/import-notebook-results.js` gains one more responsibility: after computing its skip list (in both `--dry-run` and real runs), write it to `data/notebook-extracts/.review-queue.json` (gitignored, same convention as the existing `.imported.json` marker). Each element:

```json
{
  "importKey": "22-08-2023.pdf#1",
  "sourceFile": "22-08-2023.pdf",
  "dateRaw": "22nd August 2023",
  "dateIso": "2023-08-22",
  "gameNameRaw": "Moniters",
  "variantNotes": null,
  "formatType": "team_win_loss",
  "participants": [{ "nameRaw": "...", "resultRaw": "..." }],
  "reason": "unmatched_game" | "ambiguous_outcome" | "processing_error",
  "detail": "Every participant needs a team for a team_scored game",
  "resolvedGameId": null,
  "dismissed": false
}
```

`importKey` is the same stable id already used for the `.imported.json` marker, so re-running the script after a partial fix **merges** rather than overwrites: entries no longer in the fresh skip list are dropped (they got fixed), entries still present keep their existing `dismissed`/`resolvedGameId` values from the prior file, and genuinely new skips are added fresh.

### Page: `/clubs/[clubId]/import-review`

A normal page in the app (`AppShell`, existing design system — not a separate tool), gated the same as the existing add-result flow (signed-in club member, no extra owner check — this doesn't touch other members' data any more riskily than recording a result already does). Server Component reads the local JSON file directly (`fs`, `server-only`) alongside `getAllBoardgames(clubId)` for the game-search list. Entries grouped by `dateIso`, each rendered as a card:

- Game name (raw), a reason badge, and the `detail` message when present.
- The raw participants list: name + `resultRaw` for each, exactly as extracted — this is the "don't make me go find the photo again" part.
- **If `reason === "unmatched_game"` and no `resolvedGameId` yet**: a `Combobox` searching `getAllBoardgames(clubId)` to attach an existing game, plus a plain link to `/clubs/[clubId]/games/new` to create one (after adding it there, the user picks it from the same Combobox on return).
- **Once a game is known** (already matched — `ambiguous_outcome` and `processing_error` entries always have a resolved game, since matching happens before either failure mode can occur — or just resolved above for a former `unmatched_game`): an "Add result →" action.
- **Dismiss** — always available.

### Server Actions (new, in a new file `src/app/lib/db/import-review-actions.ts`)

- `resolveReviewItemGame(clubId, importKey, gameId)` — rewrites the queue file, setting `resolvedGameId` on the matching entry.
- `dismissReviewItem(clubId, importKey)` — rewrites the queue file, setting `dismissed: true` on the matching entry.
- `goToAddResult(clubId, importKey)` — looks up the entry's `dateIso`, finds-or-creates a `sessions` row for `(clubId, dateIso)` (new helper, `findOrCreateSessionForDate`, added to `src/app/lib/db/sessions-actions.ts` — the equivalent logic already exists inside the import script's `resolveSession` but isn't reusable from the app today), then `redirect()`s to `/clubs/${clubId}/sessions/${sessionId}/results/new`. A session might not exist yet if every entry on that date failed to import, so this can't just assume one's already there.

All three are plain redirects/file rewrites, not deletions — an item only disappears from the page once it's actually gone from the regenerated queue file (fixed) or marked `dismissed`.

## Out of scope

- Any form of automatic re-scoring/re-mapping when a game gets attached to a previously-unmatched entry — the user still goes through the real add-result form even after resolving the game.
- Detecting that a result was actually entered — purely manual dismiss/track.
- Any change to the existing `ResultForm`/add-result page itself.
