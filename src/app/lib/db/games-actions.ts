"use server";
// src/app/lib/db/games-actions.ts
//
// Every Server Action for the games/catalog domain. Split out of games.ts -
// see the header comment in players.ts for why. Must NOT `import "server-only"`.
import { and, eq, ne } from "drizzle-orm";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { v4 as uuidv4 } from "uuid";
import { auth } from "@clerk/nextjs/server";
import { db } from "@/db/client";
import { games, clubGameVariants, plays, sessions } from "@/db/schema";
import { WIN_CONDITION_UI_TO_DB, SCORING_DIRECTION_UI_TO_DB } from "./games";
import { checkIfPlayerIsClubMember } from "./players";
import { checkIfPlayerIsClubOwner } from "./clubs";

export async function addNewBoardGame(formData: FormData) {
  const name = formData.get("gameName")?.toString();
  const winConditionUi = formData.get("winCondition")?.toString();
  const clubId = formData.get("clubId")?.toString();
  const scoringDirectionUi = formData.get("scoringDirection")?.toString();
  const roleOneLabel = formData.get("roleOneLabel")?.toString().trim() || null;
  const roleTwoLabel = formData.get("roleTwoLabel")?.toString().trim() || null;
  const neitherLabel = formData.get("neitherLabel")?.toString().trim() || null;

  if (!name || !winConditionUi || !clubId) {
    throw new Error("Missing required fields");
  }

  const { userId } = await auth();
  if (!userId) {
    throw new Error("Unauthorized");
  }
  const isMember = await checkIfPlayerIsClubMember(userId, clubId);
  if (!isMember) {
    throw new Error("Forbidden");
  }

  const winCondition = WIN_CONDITION_UI_TO_DB[winConditionUi];
  const scoringDirection = scoringDirectionUi
    ? SCORING_DIRECTION_UI_TO_DB[scoringDirectionUi]
    : null;

  if (winCondition === "hidden_traitor") {
    if (!roleOneLabel || !roleTwoLabel || !neitherLabel) {
      throw new Error("Hidden traitor games require role one, role two, and neither-wins labels");
    }
    const labels = [roleOneLabel, roleTwoLabel, neitherLabel];
    if (new Set(labels).size !== labels.length) {
      throw new Error("Hidden traitor labels must be distinct");
    }
  }

  const ruleFields = {
    winCondition,
    scoringDirection,
    roleOneLabel: winCondition === "hidden_traitor" ? roleOneLabel : null,
    roleTwoLabel: winCondition === "hidden_traitor" ? roleTwoLabel : null,
    neitherLabel: winCondition === "hidden_traitor" ? neitherLabel : null,
  };

  const [existingGame] = await db.select().from(games).where(eq(games.name, name));

  if (!existingGame) {
    await db.insert(games).values({ id: uuidv4(), name, ...ruleFields });
  } else if (
    existingGame.winCondition !== ruleFields.winCondition ||
    existingGame.scoringDirection !== ruleFields.scoringDirection ||
    existingGame.roleOneLabel !== ruleFields.roleOneLabel ||
    existingGame.roleTwoLabel !== ruleFields.roleTwoLabel ||
    existingGame.neitherLabel !== ruleFields.neitherLabel
  ) {
    await db
      .insert(clubGameVariants)
      .values({ clubId, gameId: existingGame.id, ...ruleFields })
      .onConflictDoUpdate({
        target: [clubGameVariants.clubId, clubGameVariants.gameId],
        set: ruleFields,
      });
  }

  redirect(`/clubs/${clubId}`);
}

// The games catalog is shared across clubs, but anyone can become a club
// owner (addNewClub), so "caller owns some club" is no real barrier. A
// rename or merge that would change what OTHER clubs see - their recorded
// plays or their rule variants - must be refused rather than applied on
// that club's behalf without its owner ever being involved.
async function assertGameNotUsedOutsideClub(gameId: string, clubId: string) {
  const [outsidePlay] = await db
    .select({ id: plays.id })
    .from(plays)
    .innerJoin(sessions, eq(plays.sessionId, sessions.id))
    .where(and(eq(plays.gameId, gameId), ne(sessions.clubId, clubId)))
    .limit(1);
  const [outsideVariant] = await db
    .select({ clubId: clubGameVariants.clubId })
    .from(clubGameVariants)
    .where(and(eq(clubGameVariants.gameId, gameId), ne(clubGameVariants.clubId, clubId)))
    .limit(1);
  if (outsidePlay || outsideVariant) {
    throw new Error("This game is also used by other clubs, so it can't be renamed or merged from here");
  }
}

export async function renameGame(gameId: string, clubId: string, name: string) {
  const { userId } = await auth();
  if (!userId) {
    throw new Error("Unauthorized");
  }
  const isOwner = await checkIfPlayerIsClubOwner(clubId, userId);
  if (!isOwner) {
    throw new Error("Forbidden");
  }
  await assertGameNotUsedOutsideClub(gameId, clubId);
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error("Game name cannot be empty");
  }
  await db.update(games).set({ name: trimmed }).where(eq(games.id, gameId));
  revalidatePath(`/clubs/${clubId}/games`);
}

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

  // Covers both other clubs' plays (the UPDATE below is not club-scoped)
  // and their private club_game_variants rule customizations.
  await assertGameNotUsedOutsideClub(fromId, clubId);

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
