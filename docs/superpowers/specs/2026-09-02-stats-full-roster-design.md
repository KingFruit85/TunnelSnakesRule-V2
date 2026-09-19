# Club Stats: Show the Full Roster — Design

## Context

The `/clubs/[clubId]/stats` page's "Most wins" list only shows members who've played at least one game — `getClubStats` (`src/app/lib/db/stats.ts`) computes a stat row for every club member but then filters out anyone with `played === 0` before returning. The user wants the page to show the whole club, in descending win order, rather than silently omitting members who haven't played yet. This is the first of several stats/visualization ideas discussed for the club pages (see brainstorm notes in conversation) — deliberately scoped small as the first increment rather than building the full suite at once.

Decision made during brainstorming: members with zero games played should NOT be folded into the ranked list itself (ranking someone "3rd" purely by tying everyone else at 0-0 is meaningless) — instead they get their own de-emphasized "Yet to play" section below the ranked leaderboard.

## Design

**Data layer** (`src/app/lib/db/stats.ts`): `getClubStats` already builds a `tally: Map<string, ClubStatsRow>` seeded from every club member (`getAllPlayersInClub`), so rows for never-played members already exist at `{ wins: 0, played: 0 }` — nothing new to compute, just changing what happens to those rows at the end of the function. Replace the current single filter+sort:

```ts
const leaderboard = [...tally.values()]
  .filter((row) => row.played > 0)
  .sort((a, b) => b.wins - a.wins || b.played - a.played);
```

with a partition into two arrays:

```ts
const leaderboard = [...tally.values()]
  .filter((row) => row.played > 0)
  .sort((a, b) => b.wins - a.wins || b.played - a.played);

const yetToPlay = [...tally.values()]
  .filter((row) => row.played === 0)
  .sort((a, b) => a.name.localeCompare(b.name));
```

`ClubStats` gains a `yetToPlay: ClubStatsRow[]` field alongside the existing `leaderboard`. The early-return path for `sessionIds.length === 0` (no sessions at all yet) also needs to return `yetToPlay: [...tally.values()]` in that case (every member is "yet to play" when there are no sessions) instead of the current `leaderboard: []` with nothing else shown.

**UI** (`src/app/clubs/[clubId]/stats/page.tsx`): the existing "Most wins" block is unchanged — same heading, same ranked rows, same `EmptyState` when `leaderboard.length === 0`. A new block renders below it, only when `stats.yetToPlay.length > 0`:

- A heading matching this page's existing inline style (`text-[11px] font-semibold uppercase tracking-[0.1em] text-accent-700`, not the app-wide `SectionHeader` component, to stay consistent with how this file already does its "Most wins" heading), reading "Yet to play".
- One row per member: `InitialSquare` + name only, no rank number and no win-count badge (nothing to compare), wrapped at reduced opacity (`opacity-60`) to visually de-emphasize it relative to the ranked list above.

## Testing / verification

- `npx tsc --noEmit` and `npm run build` (this project's established pattern — `tsc` passing doesn't guarantee the Next.js build works for server/page changes).
- Manual browser check against the real "The Tunnel Snakes" club data: confirm the ranked list is unchanged in ordering, confirm any club members who haven't played anything appear in "Yet to play" below it, confirm the section is absent entirely for a club where everyone's played at least once.

## Out of scope

Every other stat/visualization idea from the brainstorm (win rate %, head-to-head records, score trends, co-op/hidden-role stats, attendance, etc.) — this is just the first, smallest increment.
