"use server";
// src/app/lib/db/players-actions.ts
//
// Every Server Action for the players/club-membership domain. Split out of
// players.ts because Next.js requires Server Actions consumed by a Client
// Component to live in a file whose first line is this module-level
// "use server" directive - a per-function directive doesn't work once the
// sibling reads file (players.ts) is also reachable from client code via
// `import "server-only"`. This file must NOT `import "server-only"` itself;
// the "use server" directive already guarantees server-only execution, and
// mixing both is what caused the original break.
import { and, eq, inArray, notInArray } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { revalidatePath } from "next/cache";
import { auth, currentUser } from "@clerk/nextjs/server";
import { db } from "@/db/client";
import { players, clubMembers, joinRequests, clubs, leaderboardResults, teamResults, outcomeResults } from "@/db/schema";
import { findPlayerByExternalId, ensurePlayerProfile } from "./players";
import { checkIfPlayerIsClubOwner } from "./clubs";

export async function addNewPlayer(formData: FormData) {
  const { userId } = await auth();
  if (!userId) {
    throw new Error("Unauthorized");
  }
  const name = formData.get("playerName")?.toString();
  if (!name) {
    throw new Error("Missing player name");
  }

  const [existing] = await db.select().from(players).where(eq(players.name, name));
  if (existing) {
    throw new Error("User with that name already exists");
  }

  const [inserted] = await db
    .insert(players)
    .values({ externalId: uuidv4(), name })
    .returning();

  return inserted.id;
}

// addPlayerToClub/declineAccessRequest are called from JoinRequestRow.tsx
// with player.externalId (the Clerk id), matching today's real call site -
// so these resolve to the internal players.id themselves, in one place,
// rather than pushing that resolution onto every caller. Throws instead of
// tolerating a miss, unlike findPlayerByExternalId, since these three
// callers are mutations that can't proceed without a real player row.
async function resolvePlayerByExternalId(externalId: string) {
  const player = await findPlayerByExternalId(externalId);
  if (!player) {
    throw new Error(`Player with externalId ${externalId} not found`);
  }
  return player;
}

// addPlayerToClub/declineAccessRequest approve or decline someone else's
// join request, so only that club's owner may call them - checked directly
// against the clubs table here (not by importing clubs.ts's
// checkIfPlayerIsClubOwner, which would create a circular import, since
// clubs-actions.ts already imports addPlayerToClub from this file).
async function assertIsClubOwner(clubId: string, callerExternalId: string) {
  const caller = await findPlayerByExternalId(callerExternalId);
  const [club] = await db.select().from(clubs).where(eq(clubs.id, clubId));
  if (!caller || !club || club.ownerId !== caller.id) {
    throw new Error("Forbidden");
  }
}

export async function addPlayerToClub(playerExternalId: string, clubId: string) {
  const { userId } = await auth();
  if (!userId) {
    throw new Error("Unauthorized");
  }
  await assertIsClubOwner(clubId, userId);
  const player = await resolvePlayerByExternalId(playerExternalId);
  // Owning a club is not enough to add an arbitrary player to it - anyone
  // can create a club (addNewClub), so without this an attacker could
  // force-add any player whose Clerk id they've seen, which then unlocks
  // renamePlayer/mergePlayer against that player (both only check
  // membership in the caller's club). Only approve an actual pending
  // request - except the owner adding themselves, which is how addNewClub
  // seeds a new club's first member.
  if (playerExternalId !== userId) {
    const [request] = await db
      .select()
      .from(joinRequests)
      .where(and(eq(joinRequests.playerId, player.id), eq(joinRequests.clubId, clubId)));
    if (!request) {
      throw new Error("No pending join request from that player");
    }
  }
  await db.insert(clubMembers).values({ playerId: player.id, clubId });
  await db
    .delete(joinRequests)
    .where(and(eq(joinRequests.playerId, player.id), eq(joinRequests.clubId, clubId)));
  revalidatePath(`/clubs/${clubId}`);
}

export async function declineAccessRequest(playerExternalId: string, clubId: string) {
  const { userId } = await auth();
  if (!userId) {
    throw new Error("Unauthorized");
  }
  await assertIsClubOwner(clubId, userId);
  const player = await resolvePlayerByExternalId(playerExternalId);
  await db
    .delete(joinRequests)
    .where(and(eq(joinRequests.playerId, player.id), eq(joinRequests.clubId, clubId)));
  revalidatePath(`/clubs/${clubId}`);
}

export async function requestAccessToClub(clubId: string) {
  const user = await currentUser();
  if (!user) {
    throw new Error("Unauthorized");
  }
  // Own profile, not someone else's - self-heal rather than throw, since
  // the caller may never have rendered "/" (see ensurePlayerProfile).
  const player = await ensurePlayerProfile(user);
  await db.insert(joinRequests).values({ id: uuidv4(), playerId: player.id, clubId });
}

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

export async function removePlayerFromClub(playerId: string, clubId: string) {
  const { userId } = await auth();
  if (!userId) {
    throw new Error("Unauthorized");
  }
  const isOwner = await checkIfPlayerIsClubOwner(clubId, userId);
  if (!isOwner) {
    throw new Error("Forbidden");
  }
  // Same cross-tenant scope check as renamePlayer/mergePlayer above -
  // without it, any club owner could pass any playerId at all and remove a
  // player who has nothing to do with their club.
  const [membership] = await db
    .select()
    .from(clubMembers)
    .where(and(eq(clubMembers.playerId, playerId), eq(clubMembers.clubId, clubId)));
  if (!membership) {
    throw new Error("Forbidden");
  }
  // The owner is themselves a clubMembers row (see addNewClub), and every
  // page gates on checkIfPlayerIsClubMember - removing it would lock the
  // owner out of their own club.
  const [club] = await db.select().from(clubs).where(eq(clubs.id, clubId));
  if (club?.ownerId === playerId) {
    throw new Error("Cannot remove the club owner");
  }

  // Historical result rows (leaderboard/team/outcome) are left untouched -
  // this only revokes current membership, the same distinction
  // getAllPlayersBySessionId's historical roster already relies on
  // elsewhere (see its header comment / the otherPlayer fixture in
  // verify-data-layer.js).
  await db
    .delete(clubMembers)
    .where(and(eq(clubMembers.playerId, playerId), eq(clubMembers.clubId, clubId)));
  revalidatePath("/players");
  revalidatePath(`/clubs/${clubId}`);
}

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
  // player's data globally, not scoped to clubId - if fromId also belonged
  // to some other club, this merge would silently move that other club's
  // results and delete/migrate its membership row too, without that club's
  // owner ever being part of this request. Import cleanup - the actual use
  // case for this feature - virtually always involves players who only
  // exist in the one club being imported into, so this doesn't block the
  // common case; it blocks the cross-tenant one.
  //
  // Only fromId's outside memberships matter here, not toId's - toId keeps
  // every membership/result row it already had untouched by this merge
  // (reassignResultRows and the membership migration below only ever move
  // or delete fromId's rows), so toId belonging to some other club the
  // caller doesn't own is not itself a cross-tenant risk. Checking toId too
  // would just block legitimate merges into a multi-club owner's player,
  // like the club owner's own real account absorbing a stray unlinked one.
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

  const hasOutsideMembership = allMemberships.some((m) => m.playerId === fromId && m.clubId !== clubId);
  if (hasOutsideMembership) {
    throw new Error(
      "Cannot merge a player who belongs to other clubs - this merge would affect data outside this club"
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
