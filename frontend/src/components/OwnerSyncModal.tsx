import { useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { postOwnerSync } from "@/lib/api";

interface OwnerSyncModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSynced: () => void;
}

export function OwnerSyncModal({ open, onOpenChange, onSynced }: OwnerSyncModalProps) {
  const [passphrase, setPassphrase] = useState("");
  const [force, setForce] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [output, setOutput] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setOutput("Contacting Box Inbox, Pinecone, Meta Muse, and backstop-drill…");
    try {
      const res = await postOwnerSync(passphrase, force);
      setOutput(JSON.stringify(res.data, null, 2));
      if (res.ok) onSynced();
    } catch (err) {
      setOutput(`Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { onOpenChange(next); if (!next) setOutput(null); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Owner Box Sync</DialogTitle>
          <DialogDescription>
            Public drills and uploads execute on <code className="font-mono-tech text-[12px] text-[#E4E4E7]">backstop-drill</code> without touching Box or Meta Muse credits. Enter the owner passphrase to sync <code className="font-mono-tech text-[12px] text-[#E4E4E7]">Backstop/Inbox</code>.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="mt-4 flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="owner-pass-input" className="font-ui text-[12.5px] font-medium text-[#D4D4D8]">
              Owner passphrase
            </label>
            <input
              id="owner-pass-input"
              type="password"
              required
              autoComplete="off"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              placeholder="BACKSTOP_OWNER_PASSWORD"
              className="font-mono-tech h-9 rounded-[4px] border border-[#27272A] bg-[#09090B] px-3 text-[13px] text-[#F2F4F8] placeholder:text-[#52525B] focus:border-white/40 focus:outline-none"
            />
          </div>

          <label className="font-ui flex cursor-pointer items-center gap-2.5 text-[12.5px] text-[#D4D4D8]">
            <Checkbox checked={force} onCheckedChange={(checked) => setForce(checked === true)} />
            <span>Re-audit files already recorded in SQLite</span>
          </label>

          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={submitting}>
              {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {submitting ? "Syncing Box…" : "Run Live Box Sync"}
            </Button>
          </div>
        </form>

        {output && (
          <pre className="font-mono-tech mt-4 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-[4px] border border-[#27272A] bg-[#09090B] p-3 text-[11.5px] leading-relaxed text-[#D4D4D8]">
            {output}
          </pre>
        )}
      </DialogContent>
    </Dialog>
  );
}
