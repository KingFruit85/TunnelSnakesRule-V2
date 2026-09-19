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
