import type { RunRecord, SessionBaseline, StatusPayload, StepEvent } from "@/types";

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
export const ALLOWED_ARCHIVE_EXTS = [".zip", ".tar.gz", ".tgz", ".tar"];

export function isValidArchiveName(name: string): boolean {
  const lower = name.toLowerCase();
  return ALLOWED_ARCHIVE_EXTS.some((ext) => lower.endsWith(ext));
}

export function formatTime(iso?: string | null): string {
  if (!iso) return "—";
  return String(iso).slice(0, 19).replace("T", " ");
}

export function formatBytes(n?: number | null): string {
  const num = Number(n ?? 0);
  if (num >= 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(2)} MiB`;
  if (num >= 1024) return `${(num / 1024).toFixed(1)} KiB`;
  return `${num} B`;
}

export function shortId(id?: string | null): string {
  if (!id) return "—";
  const s = String(id);
  return s.length > 20 ? `${s.slice(0, 11)}…${s.slice(-6)}` : s;
}

export async function fetchStatus(): Promise<StatusPayload> {
  const resp = await fetch("/api/status");
  if (!resp.ok) throw new Error(`Status HTTP ${resp.status}`);
  return resp.json();
}

export async function fetchRuns(): Promise<RunRecord[]> {
  const resp = await fetch("/api/runs");
  if (!resp.ok) throw new Error(`Runs HTTP ${resp.status}`);
  const data = await resp.json();
  return data.runs ?? [];
}

export interface StreamCallbacks {
  onQueued: (message: string) => void;
  onStep: (event: StepEvent) => void;
  onResult: (run: RunRecord) => void;
  onDone: () => void;
  onError: (message: string) => void;
}

export function streamBuiltinDrill(scenario: string, cb: StreamCallbacks): () => void {
  const es = new EventSource(`/api/fire-drill/stream?scenario=${encodeURIComponent(scenario)}`);

  const cleanup = () => {
    es.close();
  };

  es.addEventListener("queued", (e) => {
    try {
      const parsed = JSON.parse((e as MessageEvent).data);
      cb.onQueued(parsed.message || "Waiting for drill microVM wipe to finish…");
    } catch {
      cb.onQueued("Waiting for drill microVM wipe to finish…");
    }
  });

  es.addEventListener("step", (e) => {
    try {
      cb.onStep(JSON.parse((e as MessageEvent).data));
    } catch {
      /* ignore malformed frame */
    }
  });

  es.addEventListener("result", (e) => {
    try {
      cb.onResult(JSON.parse((e as MessageEvent).data));
    } catch {
      /* ignore malformed frame */
    }
  });

  es.addEventListener("done", () => {
    cleanup();
    cb.onDone();
  });

  es.addEventListener("error", (e) => {
    let msg = "Live drill stream interrupted. Retry in a few seconds.";
    const data = (e as MessageEvent).data;
    if (data) {
      try {
        msg = JSON.parse(data).error || msg;
      } catch {
        /* fallback message */
      }
    }
    cleanup();
    cb.onError(msg);
  });

  return cleanup;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || "");
      const idx = res.indexOf(",");
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(new Error("Could not read selected file."));
    reader.readAsDataURL(file);
  });
}

export async function streamUploadDrill(
  file: File,
  baseline: SessionBaseline | null,
  cb: StreamCallbacks,
  signal: AbortSignal
): Promise<void> {
  const b64 = await fileToBase64(file);
  const payload: Record<string, unknown> = {
    archive_name: file.name,
    archive_base64: b64,
  };
  if (baseline) {
    payload.baseline_snapshot = baseline;
  }

  const resp = await fetch("/api/fire-drill/upload", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });

  if (!resp.ok || !resp.body) {
    let msg = `Upload rejected (HTTP ${resp.status}).`;
    try {
      const body = await resp.json();
      if (body && body.error) msg = body.error;
    } catch {
      /* ignore */
    }
    cb.onError(msg);
    return;
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buf = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const blocks = buf.split("\n\n");
    buf = blocks.pop() || "";
    for (const block of blocks) {
      let ev = "message";
      let dataLine = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) ev = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
      }
      if (!dataLine) continue;
      let parsed: Record<string, any>;
      try {
        parsed = JSON.parse(dataLine);
      } catch {
        continue;
      }
      if (ev === "queued") cb.onQueued(parsed.message || "Waiting for drill wipe…");
      else if (ev === "step") cb.onStep(parsed as StepEvent);
      else if (ev === "result") cb.onResult(parsed as RunRecord);
      else if (ev === "error") cb.onError(parsed.error || "Upload restore failed.");
    }
  }
  cb.onDone();
}

export function downloadProofFile(run: RunRecord, isLive: boolean, kind: "json" | "md"): void {
  if (!isLive && run.run_id && run.mode === "box_sync") {
    window.open(`/api/runs/${encodeURIComponent(run.run_id)}/proof.${kind}`, "_blank", "noopener");
    return;
  }
  const stem = `${run.backup_series || "backstop"}-${String(run.verdict || "run").toLowerCase()}`;
  const content =
    kind === "json"
      ? JSON.stringify(run.proof_certificate || {}, null, 2)
      : run.proof_markdown || `# Backstop Restore Proof — ${run.archive_name}\n\nVerdict: ${run.verdict}\n`;
  const mime = kind === "json" ? "application/json;charset=utf-8" : "text/markdown;charset=utf-8";
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${stem}.backstop-proof.${kind}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function postOwnerSync(passphrase: string, force: boolean): Promise<{ ok: boolean; status: number; data: unknown }> {
  const resp = await fetch("/api/owner/sync", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Owner-Passphrase": passphrase,
    },
    body: JSON.stringify({ force }),
  });
  const data = await resp.json();
  return { ok: resp.ok, status: resp.status, data };
}
