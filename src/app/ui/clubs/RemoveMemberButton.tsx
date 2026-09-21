"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { removePlayerFromClub } from "@/app/lib/db/players-actions";
import Button from "@/app/ui/ds/Button";

export interface RemoveMemberButtonProps {
  playerId: string;
  playerName: string;
  clubId: string;
}

export default function RemoveMemberButton({ playerId, playerName, clubId }: RemoveMemberButtonProps) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const handleRemove = () => {
    setError(null);
    startTransition(async () => {
      try {
        await removePlayerFromClub(playerId, clubId);
        setConfirming(false);
        router.refresh();
      } catch {
        setError("Something went wrong — try again.");
      }
    });
  };

  if (!confirming) {
    return (
      <Button variant="secondary" compact onClick={() => setConfirming(true)}>
        Remove
      </Button>
    );
  }

  return (
    <div className="flex w-full flex-col items-end gap-1">
      <p className="text-[12.5px] text-text opacity-70">Remove {playerName} from this club?</p>
      <div className="flex gap-2">
        <Button variant="secondary" compact disabled={isPending} onClick={handleRemove}>
          {isPending ? "Removing…" : "Confirm remove"}
        </Button>
        <Button variant="secondary" compact disabled={isPending} onClick={() => setConfirming(false)}>
          Cancel
        </Button>
      </div>
      {error && <p className="text-[12px] text-accent-700">{error}</p>}
    </div>
  );
}
