// src/app/lib/db/players.ts
//
// Reads only. Mutations live in players-actions.ts - Next.js requires
// Server Actions consumed by a Client Component to come from a file whose
// FIRST LINE is a module-level "use server" directive, not mixed into a
// file that also `import "server-only"`s and is reachable from client code.
// (Discovered the hard way: a per-function "use server" inside a file that
// also has `import "server-only"` and gets imported - even just for a type
// or an unrelated read - by any "use client" component breaks the build.)
import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db/client";
import { players, clubMembers, joinRequests } from "@/db/schema";
import { Player } from "@/app/lib/definitions";
import type { User } from "@clerk/nextjs/server";

function toPlayer(row: typeof players.$inferSelect): Player {
  return {
    id: row.id,
    externalId: row.externalId,
    name: row.name,
    avatar: row.avatar ?? "",
  };
}

export async function getPlayerById(id: string): Promise<Player> {
  const [row] = await db.select().from(players).where(eq(players.id, id));
  if (!row) {
    throw new Error(`Player ${id} not found`);
  }
  return toPlayer(row);
}

export async function getAllPlayers(): Promise<Player[]> {
  const rows = await db.select().from(players);
  return rows.map(toPlayer);
}

export async function getPlayersByIds(ids: string[]): Promise<Player[]> {
  if (ids.length === 0) {
    return [];
  }
  const rows = await db.select().from(players).where(inArray(players.id, ids));
  return rows.map(toPlayer);
}

export async function getPlayerByExternalId(externalId: string): Promise<Player> {
  const [row] = await db.select().from(players).where(eq(players.externalId, externalId));
  if (!row) {
    throw new Error(`Player with externalId ${externalId} not found`);
  }
  return toPlayer(row);
}

export async function checkIfUserHasPlayerProfile(externalId: string) {
  const [row] = await db.select().from(players).where(eq(players.externalId, externalId));
  return Boolean(row);
}

export async function createNewPlayerRecord(user: User) {
  await db.insert(players).values({
    externalId: user.id,
    name: user.firstName ?? "",
    avatar: user.imageUrl,
  });
}

// Provisioning a player's own row only ever happened as a side effect of
// rendering "/" (see page.tsx). That breaks for anyone Clerk signs in via a
// deep link instead - auth.protect()'s redirectToSignIn() sends them back to
// the page they originally requested, not to "/", so page.tsx's
// check-then-create never runs and every Server Action that assumes the
// caller already has a players row (requestAccessToClub, addNewClub) 500s.
// Call this at those entry points instead of assuming the row exists.
export async function ensurePlayerProfile(user: User): Promise<Player> {
  const existing = await findPlayerByExternalId(user.id);
  if (existing) {
    return toPlayer(existing);
  }
  const [inserted] = await db
    .insert(players)
    .values({
      externalId: user.id,
      name: user.firstName ?? "",
      avatar: user.imageUrl,
    })
    .returning();
  return toPlayer(inserted);
}

export async function addImageToPlayer(blobUri: string, playerId: string) {
  await db.update(players).set({ avatar: blobUri }).where(eq(players.id, playerId));
  revalidatePath("/players");
}

// Shared by every function below (and by players-actions.ts) that's handed
// a Clerk external id instead of the internal players.id - one query,
// tolerant of a miss (returns undefined) rather than throwing, since reads
// generally want "not found" to mean false/empty, not an error.
export async function findPlayerByExternalId(externalId: string) {
  const [player] = await db.select().from(players).where(eq(players.externalId, externalId));
  return player;
}

// Called from api/session/upload/route.ts with the Clerk external id
// (tp.userId from auth()), not the internal players.id - resolve it here,
// tolerating an unknown external id as "not a member" rather than throwing.
export async function checkIfPlayerIsClubMember(playerExternalId: string, clubId: string) {
  const player = await findPlayerByExternalId(playerExternalId);
  if (!player) {
    return false;
  }
  const [row] = await db
    .select()
    .from(clubMembers)
    .where(and(eq(clubMembers.playerId, player.id), eq(clubMembers.clubId, clubId)));
  return Boolean(row);
}

// Called from AvailableClubs.tsx with the Clerk external id - one query for
// every pending request the player has across all clubs, so the caller can
// check membership in the returned Set instead of querying per-club (which
// is what this replaced: a checkAccessRequestStatus-per-club N+1 loop).
export async function getPendingJoinRequestClubIds(playerExternalId: string): Promise<Set<string>> {
  const player = await findPlayerByExternalId(playerExternalId);
  if (!player) {
    return new Set();
  }
  const rows = await db
    .select({ clubId: joinRequests.clubId })
    .from(joinRequests)
    .where(eq(joinRequests.playerId, player.id));
  return new Set(rows.map((row) => row.clubId));
}

export type AccessRequest = {
  player: Player;
  requestedAt: Date;
};

export async function getAllAcessRequests(clubId: string): Promise<AccessRequest[]> {
  const rows = await db
    .select({ player: players, requestedAt: joinRequests.requestedAt })
    .from(joinRequests)
    .innerJoin(players, eq(joinRequests.playerId, players.id))
    .where(eq(joinRequests.clubId, clubId));

  return rows.map((row) => ({ player: toPlayer(row.player), requestedAt: row.requestedAt }));
}
