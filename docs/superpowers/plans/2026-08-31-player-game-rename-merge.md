# Player & Game Rename/Merge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a club owner rename a player/game and merge two duplicate player/game records into one (moving all their plays/results over), so mistakes from the notebook import — or any future manual-entry typo — can be fixed without touching the database directly.

**Architecture:** Two new pairs of Server Actions (`renamePlayer`/`mergePlayer` in `players-actions.ts`, `renameGame`/`mergeGame` in `games-actions.ts`), gated by the existing `checkIfPlayerIsClubOwner` check, plus one shared client component (`RenameMergeControls`) wired into the existing `/players` page and a new `/clubs/[clubId]/games` list page (today the club page only shows a game *count*, no per-game rows to attach an edit affordance to).

**Tech Stack:** Next.js Server Actions, Drizzle ORM, existing design-system components (`Combobox`, `Button`, `IconButton`).

**Spec:** `docs/superpowers/specs/2026-08-31-notebook-results-import-design.md` (Part 2).

**Testing note:** These Server Actions call Clerk's `auth()` internally, which throws outside a real Next.js request context — the same constraint `scripts/verify-data-layer.js`'s own header comment documents for every other auth-gated write path in this codebase (`recordPlayResults`, `addNewBoardGame`, etc.), which is why that script only verifies *reads* against fixture data and defers write-path coverage to manual browser verification. This plan follows the same established precedent: no standalone test script for the new actions, manual verification in Task 6.

---

### Task 1: Player rename + merge

**Files:**
- Modify: `src/app/lib/db/players-actions.ts` (add `renamePlayer`, `mergePlayer`)

No changes needed to `players.ts` — the merge-target picker (Task 4) is scoped to the current club's own member list rather than a global player list, so no new read function is needed here.

- [ ] **Step 1: Extend the imports in `players-actions.ts`**

Change line 12 and the schema import on line 17:

```ts
import { and, eq, inArray, notInArray } from "drizzle-orm";
```

```ts
import { players, clubMembers, joinRequests, clubs, leaderboardResults, teamResults, outcomeResults } from "@/db/schema";
```

Add a new import for the owner check (`checkIfPlayerIsClubOwner` lives in `clubs.ts`, not `players.ts` — this file already imports `findPlayerByExternalId`/`ensurePlayerProfile` from `./players` on line 18, so add a second import line):

```ts
import { checkIfPlayerIsClubOwner } from "./clubs";
```

- [ ] **Step 2: Add `renamePlayer`**

Append to `src/app/lib/db/players-actions.ts`:

```ts
export async function renamePlayer(playerId: string, clubId: string, name: string) {
  const { userId } = await auth();
  if (!userId) {
    throw new Error("Unauthorized");
  }
  const isOwner = await checkIfPlayerIsClubOwner(clubId, userId);
  if (!isOwner) {
    throw new Error("Forbidden");
  }
  // Owning clubId only proves the caller can edit *that club's* players -
  // without this check, any club owner could pass any playerId at all and
  // rename a player who has nothing to do with their club (the same class
  // of cross-tenant IDOR recordPlayResults already guards against by
  // resolving clubId from the session server-side rather than trusting a
  // client-supplied value).
  const [membership] = await db
    .select()
    .from(clubMembers)
    .where(and(eq(clubMembers.playerId, playerId), eq(clubMembers.clubId, clubId)));
  if (!membership) {
    throw new Error("Forbidden");
  }
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error("Player name cannot be empty");
  }
  await db.update(players).set({ name: trimmed }).where(eq(players.id, playerId));
  revalidatePath("/players");
}
```

- [ ] **Step 3: Add `mergePlayer`**

Append below it:

```ts
// Moves every result row and club membership from `fromId` to `toId`, then
// deletes `fromId`. A result-table row only moves when `toId` doesn't
// already have a row for that same play - the three result tables' primary
// key is (playId, playerId), so a straight bulk UPDATE would throw a PK
// violation on any play where both players were recorded. Those rows are
// left on `fromId` and reported instead, rather than silently dropped or
// aborting the whole merge.
async function reassignResultRows(
  table: typeof leaderboardResults | typeof teamResults | typeof outcomeResults,
  fromId: string,
  toId: string
) {
  const collidingPlayIds = db
    .select({ playId: table.playId })
    .from(table)
    .where(eq(table.playerId, toId));

  await db
    .update(table)
    .set({ playerId: toId })
    .where(and(eq(table.playerId, fromId), notInArray(table.playId, collidingPlayIds)));
}

async function countRemaining(
  table: typeof leaderboardResults | typeof teamResults | typeof outcomeResults,
  playerId: string
) {
  const rows = await db.select({ playId: table.playId }).from(table).where(eq(table.playerId, playerId));
  return rows.length;
}

export async function mergePlayer(fromId: string, toId: string, clubId: string) {
  const { userId } = await auth();
  if (!userId) {
    throw new Error("Unauthorized");
  }
  if (fromId === toId) {
    throw new Error("Cannot merge a player into themself");
  }
  const isOwner = await checkIfPlayerIsClubOwner(clubId, userId);
  if (!isOwner) {
    throw new Error("Forbidden");
  }
  // Both sides must be members of the requesting club (same cross-tenant
  // scope check as renamePlayer - without it, any club owner could merge
  // any player in the system), AND neither side may belong to any OTHER
  // club. reassignResultRows/the membership migration below act on a
  // player's data globally, not scoped to clubId - if fromId or toId also
  // belonged to some other club, this merge would silently move that
  // other club's results and delete/migrate its membership row too,
  // without that club's owner ever being part of this request. Import
  // cleanup - the actual use case for this feature - virtually always
  // involves players who only exist in the one club being imported into,
  // so this doesn't block the common case; it blocks the cross-tenant one.
  const allMemberships = await db
    .select({ playerId: clubMembers.playerId, clubId: clubMembers.clubId })
    .from(clubMembers)
    .where(inArray(clubMembers.playerId, [fromId, toId]));

  const bothInThisClub =
    allMemberships.some((m) => m.playerId === fromId && m.clubId === clubId) &&
    allMemberships.some((m) => m.playerId === toId && m.clubId === clubId);
  if (!bothInThisClub) {
    throw new Error("Forbidden");
  }

  const hasOutsideMembership = allMemberships.some((m) => m.clubId !== clubId);
  if (hasOutsideMembership) {
    throw new Error(
      "Cannot merge players who belong to other clubs - this merge would affect data outside this club"
    );
  }

  // The neon-http Drizzle driver this app uses has no transaction support
  // (confirmed: no db.transaction() call exists anywhere in this codebase),
  // so every statement below commits immediately and independently - a
  // failure partway through cannot be rolled back. clubs.ownerId -> players
  // is the only other foreign key referencing a player row, and it's a real
  // failure mode: club owners are themselves club members (see
  // clubs-actions.ts), so "merge away a player who happens to own a club"
  // is a plausible click, not a rare edge case. Checking for it up front,
  // before any mutating statement runs, turns what would otherwise be a
  // late FK-violation landmine - one that leaves fromId's results/memberships
  // already migrated away with no clean retry - into a clean rejection with
  // zero side effects.
  const [ownedClub] = await db.select().from(clubs).where(eq(clubs.ownerId, fromId));
  if (ownedClub) {
    throw new Error("Cannot merge away a player who owns a club - transfer ownership first");
  }

  await reassignResultRows(leaderboardResults, fromId, toId);
  await reassignResultRows(teamResults, fromId, toId);
  await reassignResultRows(outcomeResults, fromId, toId);

  const remaining =
    (await countRemaining(leaderboardResults, fromId)) +
    (await countRemaining(teamResults, fromId)) +
    (await countRemaining(outcomeResults, fromId));

  if (remaining > 0) {
    throw new Error(
      `${remaining} result row(s) couldn't be moved because "${toId}" already has a result for that same play - resolve those manually before merging`
    );
  }

  // Move memberships toId doesn't already have; drop the rest (toId already
  // covers those clubs, so fromId's row there is now redundant).
  const toClubIds = await db
    .select({ clubId: clubMembers.clubId })
    .from(clubMembers)
    .where(eq(clubMembers.playerId, toId));
  const toClubIdSet = new Set(toClubIds.map((c) => c.clubId));

  const fromMemberships = await db
    .select({ clubId: clubMembers.clubId })
    .from(clubMembers)
    .where(eq(clubMembers.playerId, fromId));

  for (const membership of fromMemberships) {
    if (!toClubIdSet.has(membership.clubId)) {
      await db
        .update(clubMembers)
        .set({ playerId: toId })
        .where(and(eq(clubMembers.playerId, fromId), eq(clubMembers.clubId, membership.clubId)));
    }
  }
  await db.delete(clubMembers).where(eq(clubMembers.playerId, fromId));
  await db.delete(joinRequests).where(eq(joinRequests.playerId, fromId));

  // The upfront ownedClub check above already rejects this case before any
  // write happens, so this FK constraint (clubs.ownerId -> players.id,
  // NOT NULL) should never actually fire here - kept as a defense-in-depth
  // backstop, not the primary guard.
  await db.delete(players).where(eq(players.id, fromId));

  revalidatePath("/players");
}
```

- [ ] **Step 4: Commit**

```bash
git add src/app/lib/db/players-actions.ts
git commit -m "feat: add player rename and merge actions"
```

---

### Task 2: Game rename + merge

**Files:**
- Modify: `src/app/lib/db/games-actions.ts`

- [ ] **Step 1: Extend the imports**

Change lines 6, 11, and add a new import:

```ts
import { and, eq, ne } from "drizzle-orm";
```

```ts
import { games, clubGameVariants, plays } from "@/db/schema";
```

```ts
import { checkIfPlayerIsClubOwner } from "./clubs";
```

(Matches this file's existing relative-import style for same-directory modules — see the existing `./games`/`./players` imports on lines 12-13.)

Also add `import { revalidatePath } from "next/cache";` — not otherwise needed by this file today (the existing `addNewBoardGame` uses `redirect`, not `revalidatePath`), but both new functions below call it.

- [ ] **Step 2: Add `renameGame`**

Append to `src/app/lib/db/games-actions.ts`:

```ts
export async function renameGame(gameId: string, clubId: string, name: string) {
  const { userId } = await auth();
  if (!userId) {
    throw new Error("Unauthorized");
  }
  const isOwner = await checkIfPlayerIsClubOwner(clubId, userId);
  if (!isOwner) {
    throw new Error("Forbidden");
  }
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error("Game name cannot be empty");
  }
  await db.update(games).set({ name: trimmed }).where(eq(games.id, gameId));
  revalidatePath(`/clubs/${clubId}/games`);
}
```

- [ ] **Step 3: Add `mergeGame`**

Append below it:

```ts
export async function mergeGame(fromId: string, toId: string, clubId: string) {
  const { userId } = await auth();
  if (!userId) {
    throw new Error("Unauthorized");
  }
  if (fromId === toId) {
    throw new Error("Cannot merge a game into itself");
  }
  const isOwner = await checkIfPlayerIsClubOwner(clubId, userId);
  if (!isOwner) {
    throw new Error("Forbidden");
  }

  // Unlike the shared `games` catalog row itself (any club owner is already
  // intended to rename/merge it - the catalog is global by design), a
  // club_game_variants row is genuinely private to one club: it's how that
  // club overrides a game's rules without affecting anyone else. Without
  // this check, merging would silently reassign or delete another club's
  // rule customization as a side effect of a request that club never made
  // or consented to. Reject up front rather than mutating a third party's
  // data - same pattern as mergePlayer's cross-club rejection.
  const outsideVariants = await db
    .select({ clubId: clubGameVariants.clubId })
    .from(clubGameVariants)
    .where(and(eq(clubGameVariants.gameId, fromId), ne(clubGameVariants.clubId, clubId)));
  if (outsideVariants.length > 0) {
    throw new Error(
      "Cannot merge a game that has rule customizations in other clubs - resolve those manually first"
    );
  }

  // plays.gameId is a plain foreign key (not part of a composite primary
  // key), so every play can move over in one statement - no collision to
  // guard against, unlike club_game_variants below.
  await db.update(plays).set({ gameId: toId }).where(eq(plays.gameId, fromId));

  // club_game_variants' primary key is (clubId, gameId) - only move a
  // variant into a (club, toId) pair that doesn't already have one; leave
  // (then drop) the rest rather than erroring the whole merge.
  const toVariantClubIds = await db
    .select({ clubId: clubGameVariants.clubId })
    .from(clubGameVariants)
    .where(eq(clubGameVariants.gameId, toId));
  const toVariantClubIdSet = new Set(toVariantClubIds.map((v) => v.clubId));

  const fromVariants = await db
    .select({ clubId: clubGameVariants.clubId })
    .from(clubGameVariants)
    .where(eq(clubGameVariants.gameId, fromId));

  for (const variant of fromVariants) {
    if (!toVariantClubIdSet.has(variant.clubId)) {
      await db
        .update(clubGameVariants)
        .set({ gameId: toId })
        .where(and(eq(clubGameVariants.gameId, fromId), eq(clubGameVariants.clubId, variant.clubId)));
    }
  }
  await db.delete(clubGameVariants).where(eq(clubGameVariants.gameId, fromId));
  await db.delete(games).where(eq(games.id, fromId));

  revalidatePath(`/clubs/${clubId}/games`);
}
```

- [ ] **Step 4: Commit**

```bash
git add src/app/lib/db/games-actions.ts
git commit -m "feat: add game rename and merge actions"
```

---

### Task 3: Shared rename/merge UI control

**Files:**
- Create: `src/app/ui/clubs/RenameMergeControls.tsx`

- [ ] **Step 1: Write the component**

```tsx
// src/app/ui/clubs/RenameMergeControls.tsx
"use client";
import { useState } from "react";
import { Pencil } from "lucide-react";
import Combobox from "@/app/ui/ds/Combobox";
import Button from "@/app/ui/ds/Button";
import IconButton from "@/app/ui/ds/IconButton";

export interface RenameMergeControlsProps {
  id: string;
  clubId: string;
  currentName: string;
  mergeOptions: { id: string; label: string }[];
  renameAction: (id: string, clubId: string, name: string) => Promise<void>;
  mergeAction: (fromId: string, toId: string, clubId: string) => Promise<void>;
}

export default function RenameMergeControls({
  id,
  clubId,
  currentName,
  mergeOptions,
  renameAction,
  mergeAction,
}: RenameMergeControlsProps) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"rename" | "merge">("rename");
  const [name, setName] = useState(currentName);
  const [mergeTarget, setMergeTarget] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const targetLabel = mergeOptions.find((o) => o.id === mergeTarget)?.label ?? "";

  async function handleRename() {
    setSaving(true);
    setError(null);
    try {
      await renameAction(id, clubId, name.trim());
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save — try again.");
    } finally {
      setSaving(false);
    }
  }

  async function handleMerge() {
    setSaving(true);
    setError(null);
    try {
      await mergeAction(id, mergeTarget, clubId);
      setOpen(false);
      setConfirming(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't merge — try again.");
    } finally {
      setSaving(false);
    }
  }

  if (!open) {
    return (
      <IconButton aria-label={`Edit ${currentName}`} onClick={() => setOpen(true)}>
        <Pencil size={16} strokeWidth={2} />
      </IconButton>
    );
  }

  return (
    <div className="flex w-full flex-col gap-2 border border-divider bg-surface p-3">
      <div className="flex gap-3 text-[12px]">
        <button
          type="button"
          onClick={() => setMode("rename")}
          className={mode === "rename" ? "font-semibold text-accent" : "text-text opacity-60"}
        >
          Rename
        </button>
        <button
          type="button"
          onClick={() => setMode("merge")}
          className={mode === "merge" ? "font-semibold text-accent" : "text-text opacity-60"}
        >
          Merge into…
        </button>
      </div>

      {mode === "rename" && (
        <>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="border border-divider bg-canvas px-3 py-2 text-[14px] text-text"
          />
          <div className="flex gap-2">
            <Button variant="secondary" compact disabled={saving || !name.trim()} onClick={handleRename}>
              {saving ? "Saving…" : "Save"}
            </Button>
            <Button variant="secondary" compact onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
        </>
      )}

      {mode === "merge" && !confirming && (
        <>
          <Combobox
            options={mergeOptions.filter((o) => o.id !== id)}
            value={mergeTarget}
            onChange={setMergeTarget}
            placeholder="Choose a record to merge into…"
          />
          <div className="flex gap-2">
            <Button variant="secondary" compact disabled={!mergeTarget} onClick={() => setConfirming(true)}>
              Continue
            </Button>
            <Button variant="secondary" compact onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
        </>
      )}

      {mode === "merge" && confirming && (
        <>
          <p className="text-[13px] text-text">
            Merge <strong>{currentName}</strong> into <strong>{targetLabel}</strong>? Every play/result for{" "}
            {currentName} moves to {targetLabel}, and {currentName} is deleted. This can&apos;t be undone.
          </p>
          <div className="flex gap-2">
            <Button variant="secondary" compact disabled={saving} onClick={handleMerge}>
              {saving ? "Merging…" : "Confirm merge"}
            </Button>
            <Button variant="secondary" compact onClick={() => setConfirming(false)}>
              Back
            </Button>
          </div>
        </>
      )}

      {error && <p className="text-[12px] text-accent-700">{error}</p>}
    </div>
  );
}
```

- [ ] **Step 2: Commit**

```bash
git add src/app/ui/clubs/RenameMergeControls.tsx
git commit -m "feat: add shared rename/merge control component"
```

---

### Task 4: Wire rename/merge into the players page

**Files:**
- Modify: `src/app/players/page.tsx`

- [ ] **Step 1: Replace the file**

```tsx
// src/app/players/page.tsx
import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { getUsersClubs, resolvePlayerIdByExternalId } from "@/app/lib/db/clubs";
import { getAllPlayersInClub } from "@/app/lib/db/sessions";
import { renamePlayer, mergePlayer } from "@/app/lib/db/players-actions";
import AppShell from "@/app/ui/ds/AppShell";
import BottomNav from "@/app/ui/ds/BottomNav";
import InitialSquare from "@/app/ui/ds/InitialSquare";
import Tag from "@/app/ui/ds/Tag";
import EmptyState from "@/app/ui/ds/EmptyState";
import RenameMergeControls from "@/app/ui/clubs/RenameMergeControls";

export default async function PlayersTabPage() {
  const { userId } = await auth();
  if (!userId) redirect("/");

  const [clubs, viewerPlayerId] = await Promise.all([
    getUsersClubs(userId),
    resolvePlayerIdByExternalId(userId),
  ]);
  const perClub = await Promise.all(
    clubs.map(async (club) => ({ club, members: await getAllPlayersInClub(club.id) }))
  );
  // Merge options are scoped to the same club's own roster, not a global
  // player list - mergePlayer's server-side check requires both sides of a
  // merge to be members of the requesting club, so offering anything wider
  // here would just be a picker full of options guaranteed to fail.
  const rows = perClub.flatMap(({ club, members }) => members.map((player) => ({ player, club, members })));

  return (
    <AppShell>
      <div className="px-5 pt-5">
        <p className="text-[11px] font-semibold uppercase tracking-[0.1em] text-text opacity-55">All clubs</p>
        <h1 className="text-[30px] font-bold text-text">Players</h1>
      </div>

      <div className="flex-1">
        {rows.length === 0 ? (
          <EmptyState title="No players yet" helper="Players will show up here once your clubs have members." />
        ) : (
          <div className="mt-4 border-t-2 border-divider">
            {rows.map(({ player, club, members }) => {
              const mergeOptions = members
                .filter((m) => m.id !== player.id)
                .map((m) => ({ id: m.id, label: m.name }));
              return (
                <div key={`${club.id}-${player.id}`} className="border-b border-divider">
                  <div className="flex flex-wrap items-center gap-3 px-5 py-3">
                    <InitialSquare label={player.name} size={38} variant="accentTint" />
                    <span className="flex-1 text-[15px] text-text">{player.name}</span>
                    <Tag variant="neutral">{club.name}</Tag>
                    {club.owner === viewerPlayerId && (
                      <RenameMergeControls
                        id={player.id}
                        clubId={club.id}
                        currentName={player.name}
                        mergeOptions={mergeOptions}
                        renameAction={renamePlayer}
                        mergeAction={mergePlayer}
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <BottomNav />
    </AppShell>
  );
}
```

(`flex-wrap` on the row, plus the control's `w-full` panel, is what makes the expanded rename/merge panel drop onto its own line below the row instead of squeezing into the remaining flex space next to the avatar/name/tag.)

- [ ] **Step 2: Commit**

```bash
git add src/app/players/page.tsx
git commit -m "feat: add rename/merge controls to the players page"
```

---

### Task 5: New club games list page

**Files:**
- Create: `src/app/clubs/[clubId]/games/page.tsx`
- Modify: `src/app/clubs/[clubId]/page.tsx:102-109` (link the existing "Games" section to it)

- [ ] **Step 1: Write the games list page**

```tsx
// src/app/clubs/[clubId]/games/page.tsx
import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { getClubDetails, checkIfPlayerIsClubOwner } from "@/app/lib/db/clubs";
import { checkIfPlayerIsClubMember } from "@/app/lib/db/players";
import { getAllBoardgames } from "@/app/lib/db/games";
import { renameGame, mergeGame } from "@/app/lib/db/games-actions";
import AppShell from "@/app/ui/ds/AppShell";
import BackHeader from "@/app/ui/ds/BackHeader";
import EmptyState from "@/app/ui/ds/EmptyState";
import RenameMergeControls from "@/app/ui/clubs/RenameMergeControls";

export default async function ClubGamesPage({ params }: { params: Promise<{ clubId: string }> }) {
  const { clubId } = await params;
  const { userId } = await auth();
  if (!userId) redirect("/");

  const isMember = await checkIfPlayerIsClubMember(userId, clubId);
  if (!isMember) redirect("/clubs");

  const [club, games, isOwner] = await Promise.all([
    getClubDetails(clubId),
    getAllBoardgames(clubId),
    checkIfPlayerIsClubOwner(clubId, userId),
  ]);

  // Unlike the players page, this offers the full shared catalog as merge
  // targets, not a club-scoped subset - games are intentionally global, and
  // mergeGame's own server-side check (rejects merging a game that has a
  // rule customization belonging to another club) is what actually guards
  // against cross-club harm, not this list.
  const mergeOptions = games.map((g) => ({ id: g.id, label: g.name }));

  return (
    <AppShell>
      <BackHeader href={`/clubs/${clubId}`} title="Games" eyebrow={club.name} />

      {games.length === 0 ? (
        <EmptyState title="No games yet" helper="Add a game before recording results." />
      ) : (
        <div className="border-t-2 border-divider">
          {games.map((game) => (
            <div key={game.id} className="border-b border-divider">
              <div className="flex flex-wrap items-center gap-3 px-5 py-3">
                <span className="flex-1 text-[15px] text-text">{game.name}</span>
                {isOwner && (
                  <RenameMergeControls
                    id={game.id}
                    clubId={clubId}
                    currentName={game.name}
                    mergeOptions={mergeOptions}
                    renameAction={renameGame}
                    mergeAction={mergeGame}
                  />
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </AppShell>
  );
}
```

- [ ] **Step 2: Link the club page's Games section to the new list**

In `src/app/clubs/[clubId]/page.tsx`, this file already imports `LinkButton` (used for the existing "Add game" button at line 105). Replace lines 102-109:

```tsx
      <SectionHeader
        label={`Games (${games.length})`}
        action={
          <LinkButton href={`/clubs/${clubId}/games`} variant="secondary" compact>
            Add game
          </LinkButton>
        }
      />
```

with:

```tsx
      <SectionHeader
        label={`Games (${games.length})`}
        action={
          <div className="flex items-center gap-2">
            <LinkButton href={`/clubs/${clubId}/games`} variant="secondary" compact>
              View all
            </LinkButton>
            <LinkButton href={`/clubs/${clubId}/games/new`} variant="secondary" compact>
              Add game
            </LinkButton>
          </div>
        }
      />
```

- [ ] **Step 3: Commit**

```bash
git add src/app/clubs/\[clubId\]/games/page.tsx src/app/clubs/\[clubId\]/page.tsx
git commit -m "feat: add club games list page with rename/merge"
```

---

### Task 6: Manual end-to-end verification

- [ ] **Step 1: Start the dev server**

Run: `npm run dev`

- [ ] **Step 2: Verify rename as a non-owner is rejected**

Sign in as a club member who is *not* the owner, open `/players`, confirm no edit (pencil) icon appears next to that club's rows. Open `/clubs/<clubId>/games` for a club you don't own, confirm no edit icon appears there either.

- [ ] **Step 3: Verify rename as the owner**

Sign in as the club's owner. On `/players`, click the edit icon on one of your club's rows, rename the player, save, and confirm the new name appears immediately (list re-renders via `revalidatePath`). Repeat on `/clubs/<clubId>/games` for a game name.

- [ ] **Step 4: Verify merge**

Pick two player rows that should be the same person (e.g. if Task 4 of the notebook-import plan created both "Dominick" and "Dominich"), open the edit control on one, switch to "Merge into…", pick the other, confirm, and check: the merged-away player no longer appears on `/players`, and a session/play that used to show the old name now shows the target player instead.

- [ ] **Step 5: Verify the merge collision message**

If two duplicate players were both recorded as participants in the exact same play (unlikely in the real data, but constructible via the results edit form by adding both to one play first), attempt to merge them and confirm the action throws the "result row(s) couldn't be moved" error rather than silently dropping data or crashing.
