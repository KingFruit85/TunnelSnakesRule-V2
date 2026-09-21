"use client";
import { useState } from "react";
import Link from "next/link";
import { ChevronRight, Search } from "lucide-react";
import RenameMergeControls from "@/app/ui/clubs/RenameMergeControls";
import EmptyState from "@/app/ui/ds/EmptyState";
import { ROW_TINT_CLASS } from "@/app/ui/ds/tint";
import { BoardGame } from "@/app/lib/definitions";

export interface GamesListProps {
  clubId: string;
  games: BoardGame[];
  isOwner: boolean;
  mergeOptions: { id: string; label: string }[];
  renameAction: (id: string, clubId: string, name: string) => Promise<void>;
  mergeAction: (fromId: string, toId: string, clubId: string) => Promise<void>;
}

export default function GamesList({
  clubId,
  games,
  isOwner,
  mergeOptions,
  renameAction,
  mergeAction,
}: GamesListProps) {
  const [query, setQuery] = useState("");
  const filtered = games.filter((game) => game.name.toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <>
      <div className="border-b-2 border-divider px-5 py-3">
        <div className="flex items-center gap-2 border border-divider bg-surface px-3 py-2.5">
          <Search size={16} strokeWidth={2} className="shrink-0 text-text opacity-45" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search games…"
            aria-label="Search games"
            className="w-full bg-transparent text-[14px] text-text placeholder:text-text placeholder:opacity-45 focus:outline-none"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <EmptyState title="No games found" helper={`No games match "${query.trim()}".`} />
      ) : (
        <div>
          {filtered.map((game) => (
            <div key={game.id} className="border-b border-divider">
              <div className="flex flex-wrap items-center gap-3 px-5 py-3">
                <Link
                  href={`/clubs/${clubId}/games/${game.id}`}
                  className={`-my-3 flex flex-1 items-center gap-2 py-3 text-[15px] text-text ${ROW_TINT_CLASS}`}
                >
                  <span className="flex-1">{game.name}</span>
                  <ChevronRight size={16} strokeWidth={2} className="text-text opacity-45" />
                </Link>
                {isOwner && (
                  <RenameMergeControls
                    id={game.id}
                    clubId={clubId}
                    currentName={game.name}
                    mergeOptions={mergeOptions}
                    renameAction={renameAction}
                    mergeAction={mergeAction}
                  />
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
