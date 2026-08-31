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
