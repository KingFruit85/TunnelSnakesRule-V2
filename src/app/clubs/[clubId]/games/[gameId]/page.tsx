import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { getClubDetails } from "@/app/lib/db/clubs";
import { checkIfPlayerIsClubMember } from "@/app/lib/db/players";
import { getGameStatsForClub } from "@/app/lib/db/stats";
import AppShell from "@/app/ui/ds/AppShell";
import BackHeader from "@/app/ui/ds/BackHeader";
import InitialSquare from "@/app/ui/ds/InitialSquare";
import EmptyState from "@/app/ui/ds/EmptyState";

export default async function ClubGameStatsPage({
  params,
}: {
  params: Promise<{ clubId: string; gameId: string }>;
}) {
  const { clubId, gameId } = await params;
  const { userId } = await auth();
  if (!userId) redirect("/");

  const isMember = await checkIfPlayerIsClubMember(userId, clubId);
  if (!isMember) redirect("/clubs");

  const [club, gameStats] = await Promise.all([getClubDetails(clubId), getGameStatsForClub(clubId, gameId)]);

  return (
    <AppShell>
      <BackHeader href={`/clubs/${clubId}/games`} title={gameStats.gameName} eyebrow={club.name} />

      <div className="grid grid-cols-2 border-b-2 border-divider">
        <div className="border-r border-divider px-5 py-4">
          <p className="text-[28px] font-bold text-text">{gameStats.timesPlayed}</p>
          <p className="text-[11px] font-semibold uppercase tracking-[0.1em] text-text opacity-55">
            {gameStats.timesPlayed === 1 ? "Time played" : "Times played"}
          </p>
        </div>
        <div className="px-5 py-4">
          <p className="text-[13px] text-text">
            {gameStats.firstPlayedAt ? gameStats.firstPlayedAt.toLocaleDateString() : "—"}
          </p>
          <p className="pb-1.5 text-[11px] font-semibold uppercase tracking-[0.1em] text-text opacity-55">
            First played
          </p>
          <p className="text-[13px] text-text">
            {gameStats.lastPlayedAt ? gameStats.lastPlayedAt.toLocaleDateString() : "—"}
          </p>
          <p className="text-[11px] font-semibold uppercase tracking-[0.1em] text-text opacity-55">Last played</p>
        </div>
      </div>

      <div className="flex-1">
        {gameStats.leaderboard.length === 0 ? (
          <EmptyState title="No results logged yet" helper="Stats will appear after the first play." />
        ) : (
          <div>
            <p className="px-5 pt-4 pb-2 text-[11px] font-semibold uppercase tracking-[0.1em] text-accent-700">
              Win rates
            </p>
            {gameStats.leaderboard.map((row) => (
              <div key={row.playerId} className="flex items-center gap-3 border-b border-divider px-5 py-3">
                <InitialSquare label={row.name} size={38} variant="accentTint" />
                <div className="flex-1">
                  <p className="text-[15px] text-text">{row.name}</p>
                  <p className="text-[12px] text-text opacity-55">
                    {row.wins}/{row.played} {row.played === 1 ? "game" : "games"} won
                  </p>
                </div>
                <span className="text-[17px] font-bold text-accent-700">
                  {Math.round((row.wins / row.played) * 100)}%
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </AppShell>
  );
}
