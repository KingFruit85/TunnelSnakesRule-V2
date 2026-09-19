# Notebook Import Review Tool Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local page (`/clubs/[clubId]/import-review`) that lists notebook-import entries skipped by `scripts/import-notebook-results.js` (unmatched games, ambiguous outcomes), grouped by date with the raw extracted text shown inline, so they can be triaged and sent to the existing "Add result" form without re-deriving the skip list from console output every time.

**Architecture:** The import script writes its skip list to a local JSON file (`data/notebook-extracts/.review-queue.json`, gitignored) on every run, merging by stable id so dismissed items survive a re-run. A new Server Actions file reads/writes that file and resolves-or-creates the session needed to jump into the app's existing add-result flow — no new results-entry UI is built.

**Tech Stack:** Next.js Server Components/Actions, Drizzle ORM, existing design-system components (`Combobox`, `Button`, `Tag`).

**Spec:** `docs/superpowers/specs/2026-09-02-import-review-tool-design.md`

**Amendment (post-Task-1/3 review):** the queue file was originally unscoped by club — every review action trusted a caller-supplied `clubId` for authorization but then read/wrote from a single global file with no per-item club association. Since this user manages more than one real club, that's a genuine data-integrity gap (not just a hypothetical), not merely a hardening nitpick: a stale entry from one club could surface under another club's review page, and "Add result" could create a session in the wrong club. Every `ReviewItem` now carries `clubId` (set by the import script from its own `--club` argument), and every review action checks the found item's `clubId` against the caller's before acting. Separately, `goToAddResult` was changed to return the target URL instead of calling `redirect()` itself, since a client-side `try/catch` around the call (needed for error display) would otherwise swallow Next's redirect-throw and silently break the navigation. Task 1, 3, and 4's text below reflects the corrected versions.

---

### Task 1: Import script writes the review queue file

**Files:**
- Modify: `scripts/import-notebook-results.js`

- [ ] **Step 1: Add the queue path constant and merge/write function**

Find this line near the top of the file:

```js
const MARKER_PATH = path.join(EXTRACTS_DIR, '.imported.json');
```

Add a second constant right below it:

```js
const MARKER_PATH = path.join(EXTRACTS_DIR, '.imported.json');
const REVIEW_QUEUE_PATH = path.join(EXTRACTS_DIR, '.review-queue.json');
```

Then add this function anywhere above `main()` (e.g. right after `loadMarker()`):

```js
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
```

- [ ] **Step 2: Call it at the end of `main()`**

Find this block near the end of `main()`:

```js
  } finally {
    await client.end();
  }

  console.log(
    `\nDone. Imported ${importedCount}, already-imported ${alreadyImported}, skipped ${skipped.length}.`
  );
```

Add the call right after the `finally` block closes, before the summary log:

```js
  } finally {
    await client.end();
  }

  writeReviewQueue(skipped, clubId);

  console.log(
    `\nDone. Imported ${importedCount}, already-imported ${alreadyImported}, skipped ${skipped.length}.`
  );
```

- [ ] **Step 3: Verify by running it against real data**

Run: `npm run import:notebook-results -- --club <a real clubId> --dry-run`
Expected: exits normally as before, and `data/notebook-extracts/.review-queue.json` now exists. Inspect it (`cat "data/notebook-extracts/.review-queue.json" | head -50`) and confirm: one object per currently-skipped entry, each with `importKey`, `reason`, `participants`, `resolvedGameId: null`, `dismissed: false`.

Run it a second time with no other changes.
Expected: the file's content is unchanged (same entries, same `dismissed`/`resolvedGameId` values) — confirms the merge is stable across repeated runs.

- [ ] **Step 4: Commit**

```bash
git add scripts/import-notebook-results.js
git commit -m "feat: write skipped import entries to a local review queue file"
```

---

### Task 2: `findOrCreateSessionForDate` helper

**Files:**
- Modify: `src/app/lib/db/sessions-actions.ts`

- [ ] **Step 1: Extend the imports**

Change the top of the file from:

```ts
import { eq } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { auth } from "@clerk/nextjs/server";
import { db } from "@/db/client";
import { sessions } from "@/db/schema";
import { checkIfPlayerIsClubMember } from "./players";
```

to:

```ts
import { and, eq, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { auth } from "@clerk/nextjs/server";
import { db } from "@/db/client";
import { sessions } from "@/db/schema";
import { checkIfPlayerIsClubMember } from "./players";
```

- [ ] **Step 2: Add the function**

Append to `src/app/lib/db/sessions-actions.ts`:

```ts
// Finds the session for (clubId, dateIso) if one already exists (comparing
// only the date part, since sessions.date is a timestamptz), or creates one.
// Mirrors scripts/import-notebook-results.js's resolveSession, which can't
// be reused directly since it runs outside a Next.js request context - this
// is the app-side equivalent, used by the import review tool to jump into
// the add-result flow for a date whose every notebook entry failed to
// import (so no session was ever created for it).
export async function findOrCreateSessionForDate(clubId: string, dateIso: string): Promise<string> {
  await assertIsClubMember(clubId);

  const [existing] = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.clubId, clubId), sql`${sessions.date}::date = ${dateIso}::date`));
  if (existing) {
    return existing.id;
  }

  const [inserted] = await db
    .insert(sessions)
    .values({
      id: uuidv4(),
      clubId,
      name: `Game night — ${dateIso}`,
      date: new Date(dateIso),
      active: false,
    })
    .returning();

  revalidatePath(`/clubs/${clubId}`);
  return inserted.id;
}
```

- [ ] **Step 3: Verify**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/app/lib/db/sessions-actions.ts
git commit -m "feat: add findOrCreateSessionForDate helper"
```

---

### Task 3: Review-queue read/write Server Actions

**Files:**
- Create: `src/app/lib/db/import-review-actions.ts`

- [ ] **Step 1: Write the file**

```ts
"use server";
// src/app/lib/db/import-review-actions.ts
//
// Reads and writes the local, gitignored review-queue file that
// scripts/import-notebook-results.js produces (data/notebook-extracts/.review-queue.json).
// This file is intentionally NOT split into reads-only/actions files the
// way players.ts/players-actions.ts are - that split exists elsewhere only
// because `import "server-only"` conflicts with being reachable from a
// Client Component, and nothing here imports "server-only".
import fs from "fs";
import path from "path";
import { revalidatePath } from "next/cache";
import { auth } from "@clerk/nextjs/server";
import { checkIfPlayerIsClubMember } from "./players";
import { findOrCreateSessionForDate } from "./sessions-actions";
import { getAllBoardgames } from "./games";

const QUEUE_PATH = path.join(process.cwd(), "data", "notebook-extracts", ".review-queue.json");

export type ReviewItem = {
  importKey: string;
  clubId: string;
  sourceFile: string;
  dateRaw: string;
  dateIso: string;
  gameNameRaw: string;
  variantNotes: string | null;
  formatType: string;
  participants: { nameRaw: string; resultRaw: string; team?: string }[];
  reason: string;
  detail: string | null;
  resolvedGameId: string | null;
  dismissed: boolean;
};

async function assertIsClubMember(clubId: string) {
  const { userId } = await auth();
  if (!userId) {
    throw new Error("Unauthorized");
  }
  const isMember = await checkIfPlayerIsClubMember(userId, clubId);
  if (!isMember) {
    throw new Error("Forbidden");
  }
}

function readQueue(): ReviewItem[] {
  if (!fs.existsSync(QUEUE_PATH)) return [];
  return JSON.parse(fs.readFileSync(QUEUE_PATH, "utf8"));
}

function writeQueue(items: ReviewItem[]) {
  fs.writeFileSync(QUEUE_PATH, JSON.stringify(items, null, 2));
}

// The queue file is a single shared file across every club (whichever club
// the import script was last run for) - importKey alone isn't enough to
// authorize access to an item, since a stale entry from a club the caller
// doesn't belong to could still be sitting in the file. Every caller must
// also own the club it claims the item belongs to.
function findItemOrThrow(items: ReviewItem[], importKey: string, clubId: string): ReviewItem {
  const item = items.find((i) => i.importKey === importKey);
  if (!item) {
    throw new Error(`Review item ${importKey} not found`);
  }
  if (item.clubId !== clubId) {
    throw new Error("Forbidden");
  }
  return item;
}

export async function getReviewQueue(clubId: string): Promise<ReviewItem[]> {
  await assertIsClubMember(clubId);
  return readQueue().filter((item) => item.clubId === clubId);
}

export async function resolveReviewItemGame(clubId: string, importKey: string, gameId: string) {
  await assertIsClubMember(clubId);

  // gameId comes straight from a client-side Combobox selection - confirm
  // it's actually a real game visible to this club before persisting it,
  // rather than trusting whatever string the client sent.
  const games = await getAllBoardgames(clubId);
  if (!games.some((g) => g.id === gameId)) {
    throw new Error("That game couldn't be found");
  }

  const items = readQueue();
  const item = findItemOrThrow(items, importKey, clubId);
  item.resolvedGameId = gameId;
  writeQueue(items);
  revalidatePath(`/clubs/${clubId}/import-review`);
}

export async function dismissReviewItem(clubId: string, importKey: string) {
  await assertIsClubMember(clubId);
  const items = readQueue();
  const item = findItemOrThrow(items, importKey, clubId);
  item.dismissed = true;
  writeQueue(items);
  revalidatePath(`/clubs/${clubId}/import-review`);
}

// Returns the add-result URL rather than calling redirect() itself: this is
// invoked as a plain async call from a client component (not a <form
// action>), and Next's redirect() throws a special error that must
// propagate uncaught to work - a client-side try/catch around the call
// (needed to show a "couldn't continue" error on genuine failures) would
// swallow that throw and break the navigation instead of performing it.
// The caller does router.push(url) with the returned value instead.
export async function goToAddResult(clubId: string, importKey: string): Promise<string> {
  await assertIsClubMember(clubId);
  const items = readQueue();
  const item = findItemOrThrow(items, importKey, clubId);
  const sessionId = await findOrCreateSessionForDate(clubId, item.dateIso);
  return `/clubs/${clubId}/sessions/${sessionId}/results/new`;
}
```

- [ ] **Step 2: Verify**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/app/lib/db/import-review-actions.ts
git commit -m "feat: add review-queue read/write actions"
```

---

### Task 4: Review item component

**Files:**
- Create: `src/app/ui/clubs/ImportReviewItem.tsx`

- [ ] **Step 1: Write the component**

```tsx
"use client";
import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import Combobox from "@/app/ui/ds/Combobox";
import Button from "@/app/ui/ds/Button";
import Tag from "@/app/ui/ds/Tag";
import { resolveReviewItemGame, dismissReviewItem, goToAddResult } from "@/app/lib/db/import-review-actions";
import type { ReviewItem } from "@/app/lib/db/import-review-actions";

export interface ImportReviewItemProps {
  clubId: string;
  item: ReviewItem;
  gameOptions: { id: string; label: string }[];
}

export default function ImportReviewItem({ clubId, item, gameOptions }: ImportReviewItemProps) {
  const router = useRouter();
  const [gameId, setGameId] = useState(item.resolvedGameId ?? "");
  const [attached, setAttached] = useState(Boolean(item.resolvedGameId));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const needsGame = item.reason === "unmatched_game" && !attached;

  async function handleAttachGame() {
    if (!gameId) return;
    setSaving(true);
    setError(null);
    try {
      await resolveReviewItemGame(clubId, item.importKey, gameId);
      setAttached(true);
    } catch {
      setError("Couldn't save — try again.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDismiss() {
    setSaving(true);
    setError(null);
    try {
      await dismissReviewItem(clubId, item.importKey);
    } catch {
      setError("Couldn't dismiss — try again.");
    } finally {
      setSaving(false);
    }
  }

  async function handleAddResult() {
    setSaving(true);
    setError(null);
    try {
      const url = await goToAddResult(clubId, item.importKey);
      router.push(url);
    } catch {
      setError("Couldn't continue — try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-2 border-b border-divider px-5 py-3">
      <div className="flex items-center gap-2">
        <span className="text-[15px] font-semibold text-text">{item.gameNameRaw}</span>
        <Tag variant={item.reason === "unmatched_game" ? "accent" : "neutral"}>
          {item.reason === "unmatched_game" ? "Unmatched game" : "Ambiguous outcome"}
        </Tag>
      </div>
      {item.variantNotes && <p className="text-[12px] text-text opacity-55">{item.variantNotes}</p>}
      {item.detail && <p className="text-[12px] text-text opacity-70">{item.detail}</p>}

      <div className="flex flex-col gap-1">
        {item.participants.map((p, i) => (
          <p key={i} className="text-[13px] text-text opacity-80">
            {p.nameRaw}: {p.resultRaw}
          </p>
        ))}
      </div>

      {needsGame && (
        <Combobox
          options={gameOptions}
          value={gameId}
          onChange={setGameId}
          placeholder="Search for the right game…"
        />
      )}

      <div className="flex flex-wrap items-center gap-3">
        {needsGame ? (
          <>
            <Button variant="secondary" compact disabled={saving || !gameId} onClick={handleAttachGame}>
              {saving ? "Saving…" : "Attach game"}
            </Button>
            <Link
              href={`/clubs/${clubId}/games/new`}
              className="text-[13px] font-semibold text-accent underline underline-offset-2"
            >
              + Add new game
            </Link>
          </>
        ) : (
          <Button variant="secondary" compact disabled={saving} onClick={handleAddResult}>
            Add result →
          </Button>
        )}
        <Button variant="secondary" compact disabled={saving} onClick={handleDismiss}>
          Dismiss
        </Button>
      </div>
      {error && <p className="text-[12px] text-accent-700">{error}</p>}
    </div>
  );
}
```

- [ ] **Step 2: Verify**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/app/ui/clubs/ImportReviewItem.tsx
git commit -m "feat: add import review item component"
```

---

### Task 5: Review page

**Files:**
- Create: `src/app/clubs/[clubId]/import-review/page.tsx`

- [ ] **Step 1: Write the page**

```tsx
// src/app/clubs/[clubId]/import-review/page.tsx
import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { getClubDetails } from "@/app/lib/db/clubs";
import { checkIfPlayerIsClubMember } from "@/app/lib/db/players";
import { getAllBoardgames } from "@/app/lib/db/games";
import { getReviewQueue } from "@/app/lib/db/import-review-actions";
import AppShell from "@/app/ui/ds/AppShell";
import BackHeader from "@/app/ui/ds/BackHeader";
import EmptyState from "@/app/ui/ds/EmptyState";
import ImportReviewItem from "@/app/ui/clubs/ImportReviewItem";

export default async function ImportReviewPage({ params }: { params: Promise<{ clubId: string }> }) {
  const { clubId } = await params;
  const { userId } = await auth();
  if (!userId) redirect("/");

  const isMember = await checkIfPlayerIsClubMember(userId, clubId);
  if (!isMember) redirect("/clubs");

  const [club, games, queue] = await Promise.all([
    getClubDetails(clubId),
    getAllBoardgames(clubId),
    getReviewQueue(clubId),
  ]);

  const pending = queue.filter((item) => !item.dismissed);
  const gameOptions = games.map((g) => ({ id: g.id, label: g.name }));

  const byDate = new Map<string, typeof pending>();
  for (const item of pending) {
    const bucket = byDate.get(item.dateIso) ?? [];
    bucket.push(item);
    byDate.set(item.dateIso, bucket);
  }
  const dates = [...byDate.keys()].sort();

  return (
    <AppShell>
      <BackHeader href={`/clubs/${clubId}`} title="Import review" eyebrow={club.name} />

      {pending.length === 0 ? (
        <EmptyState
          title="Nothing to review"
          helper="Skipped notebook entries will show up here after an import run."
        />
      ) : (
        <div className="border-t-2 border-divider">
          {dates.map((date) => (
            <div key={date}>
              <p className="px-5 pt-4 pb-2 text-[11px] font-semibold uppercase tracking-[0.1em] text-accent-700">
                {date}
              </p>
              {byDate.get(date)!.map((item) => (
                <ImportReviewItem key={item.importKey} clubId={clubId} item={item} gameOptions={gameOptions} />
              ))}
            </div>
          ))}
        </div>
      )}
    </AppShell>
  );
}
```

- [ ] **Step 2: Verify with a real build**

Run: `npx tsc --noEmit`
Expected: no errors.

Run: `npm run build`
Expected: `✓ Compiled successfully`, `/clubs/[clubId]/import-review` listed among the generated routes.

- [ ] **Step 3: Commit**

```bash
git add "src/app/clubs/[clubId]/import-review/page.tsx"
git commit -m "feat: add notebook import review page"
```

---

### Task 6: Manual verification against real data

- [ ] **Step 1: Generate a real review queue**

Run: `npm run import:notebook-results -- --club 4b23cd7a-1ed0-4c15-9fd8-c3cbf819c758 --dry-run`
Confirm `data/notebook-extracts/.review-queue.json` reflects the current skip list (48 entries as of the last known count — 1 `unmatched_game`, 47 `ambiguous_outcome`).

- [ ] **Step 2: Start the dev server and sign in**

Run: `npm run dev`, open `/clubs/4b23cd7a-1ed0-4c15-9fd8-c3cbf819c758/import-review`.

- [ ] **Step 3: Walk through each interaction**

- Confirm entries are grouped by date and show the raw participant/result text.
- Pick the one `unmatched_game` entry (Dead of Winter): confirm the Combobox and "+ Add new game" link both appear, and disappear in favor of "Add result →" once a game is attached (test attaching an existing unrelated game is fine for this check — dismiss it afterward rather than leaving a wrong game attached).
- Click "Add result →" on an `ambiguous_outcome` entry whose date already has a session (e.g. 2023-01-03): confirm it lands on that session's add-result page.
- Click "Add result →" on an entry whose date might not have any successful session (check by first confirming via the DB whether every entry on some date failed — if so, use that date): confirm a new session gets created rather than erroring.
- Dismiss an entry, confirm it disappears from the list.
- Re-run `npm run import:notebook-results -- --club 4b23cd7a-1ed0-4c15-9fd8-c3cbf819c758 --dry-run` and confirm the dismissed entry does NOT reappear, while everything else is unchanged.
