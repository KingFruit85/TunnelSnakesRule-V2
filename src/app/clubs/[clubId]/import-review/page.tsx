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
