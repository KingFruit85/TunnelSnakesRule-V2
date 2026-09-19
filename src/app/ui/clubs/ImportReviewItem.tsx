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
