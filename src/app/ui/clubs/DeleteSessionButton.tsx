"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { deleteSession } from "@/app/lib/db/sessions-actions";
import Button from "@/app/ui/ds/Button";

export interface DeleteSessionButtonProps {
  sessionId: string;
  clubId: string;
}

export default function DeleteSessionButton({ sessionId, clubId }: DeleteSessionButtonProps) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const handleDelete = () => {
    setError(null);
    startTransition(async () => {
      try {
        await deleteSession(sessionId);
        router.push(`/clubs/${clubId}`);
      } catch {
        setError("Something went wrong — try again.");
      }
    });
  };

  if (!confirming) {
    return (
      <Button variant="secondary" compact onClick={() => setConfirming(true)}>
        Delete session
      </Button>
    );
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <p className="text-[12.5px] text-text opacity-70">Delete this session? This can&apos;t be undone.</p>
      <div className="flex gap-2">
        <Button variant="secondary" compact disabled={isPending} onClick={handleDelete}>
          {isPending ? "Deleting…" : "Confirm delete"}
        </Button>
        <Button variant="secondary" compact disabled={isPending} onClick={() => setConfirming(false)}>
          Cancel
        </Button>
      </div>
      {error && <p className="text-[12px] text-accent-700">{error}</p>}
    </div>
  );
}
