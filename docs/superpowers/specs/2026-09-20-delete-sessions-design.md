# Club Owner: Delete Sessions — Design

## Context

There's currently no way to remove a game session once it's created — `sessions-actions.ts` only supports creating, finishing/reopening, and editing notes on a session (any club member can do all of that, via `assertIsClubMember`). The club owner wants a way to delete a session outright (e.g. a test session, a duplicate, one entered by mistake).

Decisions made during brainstorming:
- Delete control lives only on the session detail page (`/clubs/[clubId]/sessions/[sessionId]`), not in the previous-sessions list.
- Any session can be deleted, active or finished — no restriction to finished sessions only.
- This is a **soft delete**: no DB rows for the session's plays/results are removed, and no uploaded photos are cleaned up from Vercel Blob storage (this codebase never deletes blobs anywhere today — introducing that is out of scope). The session is just marked deleted and hidden from every read path.
- No restore UI for now. The data isn't gone (a soft delete could be reversed by hand in the DB later), but there's no in-app way to undo it yet.
- Restricted to the **club owner** specifically (`checkIfPlayerIsClubOwner`), not any club member — this is a destructive, owner-level action, same tier as `renameGame`/`mergeGame` in `games-actions.ts`.

## Design

### Data model (`src/db/schema.ts`)

Add a nullable column to `sessions`:

```ts
deletedAt: timestamp("deleted_at", { withTimezone: true }),
```

No changes to `plays` or the result tables. Every existing read path already reaches plays/results *through* a session lookup (by `sessionId` or a `sessions` join), so filtering deleted sessions out at the `sessions` table is sufficient to hide everything beneath them without touching those rows.

A new Drizzle migration adds this column (`npx drizzle-kit generate`, following this project's existing migration files in `drizzle/`).

### Server action (`src/app/lib/db/sessions-actions.ts`)

New `deleteSession(id: string)`:

```ts
export async function deleteSession(id: string) {
  const [session] = await db.select().from(sessions).where(eq(sessions.id, id));
  if (!session) {
    throw new Error(`Session ${id} not found`);
  }
  const { userId } = await auth();
  if (!userId) {
    throw new Error("Unauthorized");
  }
  const isOwner = await checkIfPlayerIsClubOwner(session.clubId, userId);
  if (!isOwner) {
    throw new Error("Forbidden");
  }

  await db.update(sessions).set({ deletedAt: new Date() }).where(eq(sessions.id, id));
  revalidatePath(`/clubs/${session.clubId}`);
  revalidatePath(`/clubs/${session.clubId}/sessions/previous`);
  revalidatePath("/sessions");
}
```

This mirrors `endSession`'s shape but swaps the membership check for an owner check (same as `renameGame`/`mergeGame` in `games-actions.ts`), and needs a new import of `checkIfPlayerIsClubOwner` from `./clubs`.

### Read-path updates — exclude soft-deleted sessions everywhere

Every function that queries `sessions` directly gets an `isNull(sessions.deletedAt)` condition added to its `where`:

- `src/app/lib/db/sessions.ts`: `getAllClubSessionNames`, `getAllActiveSessionDetails`, `getAllInactiveSessions`, `getSessionDetails`.
- `src/app/lib/db/stats.ts`: `getClubStats`'s initial `clubSessions` query — this is what keeps a deleted session's plays out of club stats/leaderboards, since `sessionIds` (and everything downstream) is derived from this query.
- `src/app/lib/db/results.ts`: `getSessionPlaySummaries` (the `sessions` lookup used for its clubId/sessionId scoping check) and `getPlayForEdit` (the `plays` ⋈ `sessions` join).
- `src/app/lib/db/sessions-actions.ts`: `endSession`, `reopenSession`, `updateSessionNotes`, and `findOrCreateSessionForDate` — each already does a `select` on `sessions` before acting; adding the filter makes a deleted session look not-found to all of them, so none can mutate it or resurrect it after deletion. (`findOrCreateSessionForDate` will create a fresh session for that date instead of finding the deleted one, same as if none had ever existed.)

Existing cross-tenant scoping (matching `clubId` as well as `id`) is unaffected — this is an additional `AND`, not a replacement.

### UI

**`src/app/clubs/[clubId]/sessions/[sessionId]/page.tsx`**: fetch owner status alongside the existing `isMember` check:

```ts
const isOwner = await checkIfPlayerIsClubOwner(clubId, userId);
```

Render the new `DeleteSessionButton` next to the existing `FinishReopenButton` row, only when `isOwner` is true.

**New `src/app/ui/clubs/DeleteSessionButton.tsx`** (client component): a two-step inline confirm, following the same pattern as `RenameMergeControls`'s merge-confirmation step rather than `FinishReopenButton`'s single click (this action is irreversible from the UI, so it warrants the extra step):

- Initial state: a `Button` reading "Delete session".
- On click: shows a short confirm message ("Delete this session? This can't be undone.") with "Confirm delete" / "Cancel" buttons.
- On confirm: calls `deleteSession(sessionId)` inside `useTransition`, matching `FinishReopenButton`'s pending/error handling. On success, `router.push('/clubs/${clubId}')` (the page being viewed no longer exists, so this navigates away rather than `router.refresh()`-ing in place). On failure, shows the same inline error style used elsewhere ("Something went wrong — try again.").

## Testing / verification

- `npx tsc --noEmit` and `npm run build` (server actions + schema change — this project's established pattern, since `tsc` passing doesn't guarantee the Next.js build works).
- Manual browser check: as the owner of a real club, delete a session and confirm it disappears from the club page's active/finished lists, the previous-sessions list, and club stats; confirm direct navigation to its old URL redirects away; confirm a non-owner club member does not see the delete control.

## Out of scope

- Restoring a deleted session (no UI; would require a "deleted sessions" view + restore action).
- Cleaning up the session's uploaded photos from Vercel Blob storage.
- Deleting/hiding sessions from the previous-sessions list directly (without opening the session first).
- Any restriction based on session active/finished state — both are deletable.
