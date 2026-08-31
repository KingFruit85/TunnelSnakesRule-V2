"use client";
import { useState } from "react";
import { Pencil } from "lucide-react";
import Combobox from "@/app/ui/ds/Combobox";
import Button from "@/app/ui/ds/Button";
import IconButton from "@/app/ui/ds/IconButton";

export interface RenameMergeControlsProps {
  id: string;
  clubId: string;
  currentName: string;
  mergeOptions: { id: string; label: string }[];
  renameAction: (id: string, clubId: string, name: string) => Promise<void>;
  mergeAction: (fromId: string, toId: string, clubId: string) => Promise<void>;
}

export default function RenameMergeControls({
  id,
  clubId,
  currentName,
  mergeOptions,
  renameAction,
  mergeAction,
}: RenameMergeControlsProps) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"rename" | "merge">("rename");
  const [name, setName] = useState(currentName);
  const [mergeTarget, setMergeTarget] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const targetLabel = mergeOptions.find((o) => o.id === mergeTarget)?.label ?? "";

  async function handleRename() {
    setSaving(true);
    setError(null);
    try {
      await renameAction(id, clubId, name.trim());
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save — try again.");
    } finally {
      setSaving(false);
    }
  }

  async function handleMerge() {
    setSaving(true);
    setError(null);
    try {
      await mergeAction(id, mergeTarget, clubId);
      setOpen(false);
      setConfirming(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't merge — try again.");
    } finally {
      setSaving(false);
    }
  }

  if (!open) {
    return (
      <IconButton aria-label={`Edit ${currentName}`} onClick={() => setOpen(true)}>
        <Pencil size={16} strokeWidth={2} />
      </IconButton>
    );
  }

  return (
    <div className="flex w-full flex-col gap-2 border border-divider bg-surface p-3">
      <div className="flex gap-3 text-[12px]">
        <button
          type="button"
          onClick={() => setMode("rename")}
          className={mode === "rename" ? "font-semibold text-accent" : "text-text opacity-60"}
        >
          Rename
        </button>
        <button
          type="button"
          onClick={() => setMode("merge")}
          className={mode === "merge" ? "font-semibold text-accent" : "text-text opacity-60"}
        >
          Merge into…
        </button>
      </div>

      {mode === "rename" && (
        <>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="border border-divider bg-canvas px-3 py-2 text-[14px] text-text"
          />
          <div className="flex gap-2">
            <Button variant="secondary" compact disabled={saving || !name.trim()} onClick={handleRename}>
              {saving ? "Saving…" : "Save"}
            </Button>
            <Button variant="secondary" compact onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
        </>
      )}

      {mode === "merge" && !confirming && (
        <>
          <Combobox
            options={mergeOptions.filter((o) => o.id !== id)}
            value={mergeTarget}
            onChange={setMergeTarget}
            placeholder="Choose a record to merge into…"
          />
          <div className="flex gap-2">
            <Button variant="secondary" compact disabled={!mergeTarget} onClick={() => setConfirming(true)}>
              Continue
            </Button>
            <Button variant="secondary" compact onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
        </>
      )}

      {mode === "merge" && confirming && (
        <>
          <p className="text-[13px] text-text">
            Merge <strong>{currentName}</strong> into <strong>{targetLabel}</strong>? Every play/result for{" "}
            {currentName} moves to {targetLabel}, and {currentName} is deleted. This can&apos;t be undone.
          </p>
          <div className="flex gap-2">
            <Button variant="secondary" compact disabled={saving} onClick={handleMerge}>
              {saving ? "Merging…" : "Confirm merge"}
            </Button>
            <Button variant="secondary" compact onClick={() => setConfirming(false)}>
              Back
            </Button>
          </div>
        </>
      )}

      {error && <p className="text-[12px] text-accent-700">{error}</p>}
    </div>
  );
}
