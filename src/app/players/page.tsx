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
import RemoveMemberButton from "@/app/ui/clubs/RemoveMemberButton";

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
                      <>
                        <RenameMergeControls
                          id={player.id}
                          clubId={club.id}
                          currentName={player.name}
                          mergeOptions={mergeOptions}
                          renameAction={renamePlayer}
                          mergeAction={mergePlayer}
                        />
                        {player.id !== viewerPlayerId && (
                          <RemoveMemberButton playerId={player.id} playerName={player.name} clubId={club.id} />
                        )}
                      </>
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
