import { useEffect, useRef, useState, type DragEvent } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  Circle,
  Clock,
  Copy,
  Download,
  FileArchive,
  GitCompare,
  Loader2,
  MinusCircle,
  Pin,
  Play,
  Search,
  ShieldCheck,
  UploadCloud,
  X,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  downloadProofFile,
  formatBytes,
  formatTime,
  isValidArchiveName,
  MAX_UPLOAD_BYTES,
  shortId,
} from "@/lib/api";
import type { RunRecord, SessionBaseline, StatusPayload, StepEvent } from "@/types";

const STEP_META = [
  { key: "ingest", idx: "01", label: "Ingest" },
  { key: "unpack", idx: "02", label: "Unpack" },
  { key: "pinecone_lookup", idx: "03", label: "Baseline" },
  { key: "agent_verify", idx: "04", label: "Script" },
  { key: "policy_and_proof", idx: "05", label: "Verdict" },
  { key: "checkpoint_reset", idx: "06", label: "Wipe" },
];

const SCENARIOS = [
  { key: "silent_rot", name: "life-ledger-w2", sample: "life-ledger-w2-silent-rot.tar.gz", tag: "Silent Rot", dot: "fail" as const },
  { key: "healthy", name: "life-ledger-w1", sample: "life-ledger-w1.tar.gz", tag: "Healthy", dot: "pass" as const },
  { key: "corrupt", name: "notes-vault", sample: "notes-vault-corrupt.zip", tag: "Corrupt ZIP", dot: "fail" as const },
  { key: "zipslip", name: "plugin-backup", sample: "plugin-backup-zipslip.tar.gz", tag: "Zip-Slip", dot: "fail" as const },
  { key: "canary", name: "canary-trap", sample: "life-ledger-w1.tar.gz", tag: "Red-Team", dot: "warn" as const },
];

interface ConsolePageProps {
  status: StatusPayload | null;
  runs: RunRecord[];
  loading: boolean;
  mode: "builtin" | "upload";
  onModeChange: (mode: "builtin" | "upload") => void;
  selectedScenario: string;
  onScenarioChange: (key: string) => void;
  activeRun: RunRecord | null;
  activeRunIsLive: boolean;
  selectedRunId: string | null;
  onSelectRun: (run: RunRecord) => void;
  liveSteps: Record<string, StepEvent>;
  liveLabel: string | null;
  liveStartedAt: number | null;
  running: boolean;
  queueMessage: string | null;
  errorMessage: string | null;
  onRunBuiltin: (scenario?: string) => void;
  onCancelDrill: () => void;
  pendingFile: File | null;
  onSelectFile: (file: File | null) => void;
  onRunUpload: () => void;
  pinnedBaseline: SessionBaseline | null;
  useBaseline: boolean;
  onToggleUseBaseline: (checked: boolean) => void;
  onPinBaseline: (run: RunRecord) => void;
  onClearBaseline: () => void;
}

function verdictDot(verdict?: string): "pass" | "warn" | "fail" | "muted" {
  if (verdict === "VERIFIED") return "pass";
  if (verdict === "SILENT_ROT" || verdict === "CORRUPT" || verdict === "QUARANTINED") return "fail";
  if (verdict === "RUNNING") return "warn";
  return "muted";
}

function StepIcon({ status }: { status: string }) {
  if (status === "ok") return <CheckCircle2 className="h-3.5 w-3.5 text-[#3ECF8E]" strokeWidth={1.75} />;
  if (status === "running") return <Loader2 className="h-3.5 w-3.5 animate-spin text-[#D4A75A]" strokeWidth={1.75} />;
  if (status === "warn") return <AlertTriangle className="h-3.5 w-3.5 text-[#D4A75A]" strokeWidth={1.75} />;
  if (status === "fail" || status === "blocked") return <XCircle className="h-3.5 w-3.5 text-[#F87171]" strokeWidth={1.75} />;
  if (status === "skipped" || status === "info") return <MinusCircle className="h-3.5 w-3.5 text-[#8F95A3]" strokeWidth={1.75} />;
  return <Circle className="h-3.5 w-3.5 text-[#7D8492]" strokeWidth={1.5} />;
}

export function ConsolePage(props: ConsolePageProps) {
  const {
    status,
    runs,
    loading,
    mode,
    onModeChange,
    selectedScenario,
    onScenarioChange,
    activeRun,
    activeRunIsLive,
    selectedRunId,
    onSelectRun,
    liveSteps,
    liveLabel,
    liveStartedAt,
    running,
    queueMessage,
    errorMessage,
    onRunBuiltin,
    onCancelDrill,
    pendingFile,
    onSelectFile,
    onRunUpload,
    pinnedBaseline,
    useBaseline,
    onToggleUseBaseline,
    onPinBaseline,
    onClearBaseline,
  } = props;

  const [inspectorTab, setInspectorTab] = useState("diff");
  const [pinnedStepKey, setPinnedStepKey] = useState<string | null>(null);
  const [contrastHealthy, setContrastHealthy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (running) setPinnedStepKey(null);
  }, [running]);

  useEffect(() => {
    setContrastHealthy(false);
  }, [selectedScenario, running]);

  useEffect(() => {
    if (!running || !liveStartedAt) {
      setElapsedMs(0);
      return;
    }
    setElapsedMs(Math.max(0, Date.now() - liveStartedAt));
    const id = window.setInterval(() => {
      setElapsedMs(Math.max(0, Date.now() - liveStartedAt));
    }, 100);
    return () => window.clearInterval(id);
  }, [running, liveStartedAt]);

  const currentScenarioObj =
    SCENARIOS.find((s) => s.key === selectedScenario) ?? SCENARIOS[0];

  const stepsByKey: Record<string, StepEvent> = running
    ? liveSteps
    : Object.fromEntries((activeRun?.steps ?? []).map((s) => [s.step, s]));

  const terminalStepStatuses = new Set(["ok", "warn", "fail", "blocked", "skipped", "info"]);
  const completedCount = STEP_META.filter((m) =>
    terminalStepStatuses.has(stepsByKey[m.key]?.status ?? "")
  ).length;
  const inferredActiveKey =
    running && !queueMessage
      ? STEP_META.find((m) => !terminalStepStatuses.has(stepsByKey[m.key]?.status ?? ""))?.key ?? null
      : null;

  const latestCompletedStep = [...STEP_META]
    .reverse()
    .map((m) => stepsByKey[m.key])
    .find(Boolean);

  const inspectedStep =
    (pinnedStepKey && stepsByKey[pinnedStepKey]) || latestCompletedStep || null;

  const totalMs = Object.values(stepsByKey).reduce(
    (sum, s) => sum + Number(s?.elapsed_ms ?? 0),
    0
  );

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      /* ignore clipboard denial */
    }
  };

  const handleStageFile = (file: File | undefined) => {
    setFileError(null);
    if (!file) return;
    if (!isValidArchiveName(file.name)) {
      setFileError(`Unsupported file: ${file.name}. Allowed: .zip, .tar.gz, .tgz, .tar`);
      return;
    }
    if (file.size === 0) {
      setFileError("Selected archive is empty.");
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      setFileError(`Archive (${formatBytes(file.size)}) exceeds the 5 MiB cap.`);
      return;
    }
    onSelectFile(file);
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    handleStageFile(e.dataTransfer.files?.[0]);
  };

  const handleContrastToggle = () => {
    const next = !contrastHealthy;
    setContrastHealthy(next);
    const targetName = next ? "life-ledger-w1.tar.gz" : "life-ledger-w2-silent-rot.tar.gz";
    const match = runs.find((r) => r.archive_name === targetName);
    if (match) onSelectRun(match);
  };

  const d = status?.drill;
  const tarLabel = (() => {
    const v = activeRun?.verdict;
    if (running) return "—";
    if (v === "SILENT_ROT") return "exit 0 (missed)";
    if (v === "VERIFIED") return "exit 0 (ok)";
    if (v === "CORRUPT") return "CRC / decode error";
    if (v === "QUARANTINED") {
      return activeRun?.security_alarms?.some((a) => a.code === "ZIP_SLIP")
        ? "traversal risk"
        : "canary tripped";
    }
    return "—";
  })();

  const canPin =
    !running &&
    activeRun?.mode === "upload" &&
    activeRun?.verdict === "VERIFIED" &&
    Boolean(activeRun?.snapshot);

  const isCurrentlyPinned = Boolean(
    pinnedBaseline &&
      activeRun &&
      pinnedBaseline.archive_name === activeRun.archive_name &&
      pinnedBaseline.total_rows === (activeRun.snapshot?.total_rows ?? 0)
  );

  const canCompareW1W2 =
    selectedScenario === "silent_rot" || selectedScenario === "healthy";

  const activeRunningLabel = inspectedStep
    ? `[${inspectedStep.step}] ${inspectedStep.detail}`
    : queueMessage || "Streaming live restore from backstop-drill…";

  return (
    <div className="font-ui bg-[#09090B]">
      {/* ==================== CONSOLE HEADER & TOOLBAR ==================== */}
      <section className="border-b border-[#27272A] bg-[#0E0F12] px-12 py-6 max-sm:px-4 max-sm:py-5">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="font-ui text-[24px] font-semibold tracking-[-0.025em] text-[#F2F4F8]">
              Console
            </h1>
            {!status ? (
              <Skeleton className="mt-2 h-4 w-80 max-w-full" />
            ) : (
              <div className="mt-1.5 flex flex-wrap items-center gap-2 font-mono-tech text-[11.5px] text-[#8F95A3]">
                {d?.ok && status.ctrl_env_secrets === 0 ? (
                  <ShieldCheck className="h-3.5 w-3.5 text-[#3ECF8E]" strokeWidth={1.75} />
                ) : (
                  <AlertCircle className="h-3.5 w-3.5 text-[#F87171]" strokeWidth={1.75} />
                )}
                <span>
                  ctrl: {status.ctrl_env_secrets} keys · drill:{" "}
                  {d?.ok
                    ? `${d.egress_policy || "—"}, ${d.env_secret_count ?? 0} keys, cp ${d.checkpoint_id || "—"}, boot ${d.boot_id || "?"}`
                    : "unreachable"}{" "}
                  ·{" "}
                  {status.box_append_only_http
                    ? `Box DELETE ${status.box_append_only_http}`
                    : "Box DELETE unprobed"}
                </span>
              </div>
            )}
          </div>

          <Tabs value={mode} onValueChange={(v) => onModeChange(v as "builtin" | "upload")}>
            <TabsList>
              <TabsTrigger value="builtin">Built-in Drills</TabsTrigger>
              <TabsTrigger value="upload">Upload Archive</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        {mode === "builtin" ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Backup scenario">
              {SCENARIOS.map((sc) => {
                const selected = sc.key === selectedScenario;
                return (
                  <button
                    key={sc.key}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => onScenarioChange(sc.key)}
                    className={`font-mono-tech inline-flex items-center gap-2 rounded-[6px] border px-3 py-1.5 text-[12px] transition-colors cursor-pointer ${
                      selected
                        ? "border-white/35 bg-[#18181B] text-[#F2F4F8]"
                        : "border-[#27272A] bg-[#111113] text-[#A1A1AA] hover:border-white/20 hover:text-[#F2F4F8]"
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        sc.dot === "pass"
                          ? "bg-[#3ECF8E]"
                          : sc.dot === "warn"
                          ? "bg-[#D4A75A]"
                          : "bg-[#F87171]"
                      }`}
                    />
                    <span>{sc.name}</span>
                    <span className="text-[11px] text-[#8F95A3]">{sc.tag}</span>
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" asChild>
                <a href={`/api/samples/${currentScenarioObj.sample}`}>
                  <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Sample
                </a>
              </Button>
              {canCompareW1W2 && (
                <Button variant="outline" size="sm" onClick={handleContrastToggle}>
                  <GitCompare className="h-3.5 w-3.5" strokeWidth={1.5} />
                  {contrastHealthy ? "Show w2" : "Compare w1 / w2"}
                </Button>
              )}
              <Button size="sm" disabled={running} onClick={() => onRunBuiltin()}>
                {running ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Play className="h-3.5 w-3.5" strokeWidth={1.75} />
                )}
                {running ? "Running…" : "Run Restore Drill"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.15fr_0.85fr]">
            <div className="flex flex-col gap-2">
              <div
                role="button"
                tabIndex={0}
                onClick={() => fileInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={onDrop}
                className={`flex cursor-pointer flex-wrap items-center justify-between gap-4 rounded-[6px] border border-dashed px-5 py-5 transition-colors ${
                  dragOver
                    ? "border-[#F2F4F8] bg-white/[0.04]"
                    : "border-[#3F3F46] bg-[#111113] hover:border-white/30"
                }`}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".zip,.tar,.tgz,.tar.gz,.gz"
                  className="hidden"
                  onChange={(e) => {
                    handleStageFile(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
                <div className="flex min-w-0 items-center gap-3.5">
                  {pendingFile ? (
                    <FileArchive className="h-5 w-5 shrink-0 text-[#F2F4F8]" strokeWidth={1.5} />
                  ) : (
                    <UploadCloud className="h-5 w-5 shrink-0 text-[#8F95A3]" strokeWidth={1.5} />
                  )}
                  <div className="min-w-0">
                    <div className="truncate text-[13.5px] font-medium text-[#F2F4F8]">
                      {pendingFile ? pendingFile.name : "Drop a .zip, .tar.gz, .tgz, or .tar archive"}
                    </div>
                    <div className="font-mono-tech text-[11px] text-[#8F95A3]">
                      {pendingFile
                        ? `${formatBytes(pendingFile.size)} · ready to restore on backstop-drill`
                        : "Max 5 MiB · isolated unpack · zero Box/Meta/DB writes"}
                    </div>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    fileInputRef.current?.click();
                  }}
                >
                  Select File
                </Button>
              </div>
              {fileError && (
                <p className="font-mono-tech text-[11.5px] text-[#F87171]">{fileError}</p>
              )}
            </div>

            <div className="flex flex-col justify-between gap-3">
              <div className="rounded-[6px] border border-[#27272A] bg-[#111113] p-3.5">
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="font-mono-tech text-[10px] uppercase tracking-[0.08em] text-[#8F95A3]">
                    Session Baseline (v1 → v2 Diff)
                  </span>
                  {pinnedBaseline && (
                    <button
                      type="button"
                      onClick={onClearBaseline}
                      className="inline-flex items-center gap-1 text-[11px] text-[#A1A1AA] hover:text-[#F2F4F8] cursor-pointer"
                    >
                      <X className="h-3 w-3" strokeWidth={1.5} />
                      Clear
                    </button>
                  )}
                </div>
                {pinnedBaseline ? (
                  <div className="space-y-2">
                    <div className="font-mono-tech text-[11.5px] text-[#E4E4E7]">
                      {pinnedBaseline.archive_name} · {pinnedBaseline.file_count} files ·{" "}
                      {Object.keys(pinnedBaseline.tables).length} table(s) · {pinnedBaseline.total_rows} rows
                    </div>
                    <label className="flex cursor-pointer items-center gap-2 text-[12px] text-[#A1A1AA]">
                      <Checkbox
                        checked={useBaseline}
                        onCheckedChange={(checked) => onToggleUseBaseline(checked === true)}
                      />
                      <span>Compare next upload against pinned baseline</span>
                    </label>
                  </div>
                ) : (
                  <p className="text-[12px] leading-relaxed text-[#8F95A3]">
                    Upload a healthy v1 archive, then click <span className="text-[#D4D4D8]">Pin as Session Baseline</span> to catch silent row drops in v2.
                  </p>
                )}
              </div>

              <Button
                size="sm"
                disabled={running || !pendingFile}
                onClick={onRunUpload}
                className="w-full"
              >
                {running ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Play className="h-3.5 w-3.5" strokeWidth={1.75} />
                )}
                {running ? "Restoring on Sprite…" : "Test-Restore Archive"}
              </Button>
            </div>
          </div>
        )}

        {queueMessage && (
          <div
            role="status"
            className="mt-4 flex items-center gap-2.5 rounded-[6px] border border-[#D4A75A]/30 bg-[#D4A75A]/[0.07] px-3.5 py-2.5 text-[12.5px] text-[#E4C284]"
          >
            <Clock className="h-4 w-4 shrink-0" strokeWidth={1.5} />
            <span>{queueMessage}</span>
          </div>
        )}

        {errorMessage && (
          <div
            role="alert"
            className="mt-4 flex items-center gap-2.5 rounded-[6px] border border-[#F87171]/30 bg-[#F87171]/[0.07] px-3.5 py-2.5 text-[12.5px] text-[#FCA5A5]"
          >
            <AlertCircle className="h-4 w-4 shrink-0" strokeWidth={1.5} />
            <span>{errorMessage}</span>
          </div>
        )}
      </section>

      {/* ==================== 6-STEP EXECUTION PIPELINE ==================== */}
      <section className="relative border-b border-[#27272A] px-12 py-4 max-sm:px-4">
        {running && (
          <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-white/[0.06]">
            <div
              className="h-full bg-[#D4A75A] transition-[width] duration-300"
              style={{ width: `${Math.max(8, (completedCount / STEP_META.length) * 100)}%` }}
            />
          </div>
        )}
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2.5">
            <Badge variant="outline">
              {running
                ? "Live Run"
                : activeRun?.mode === "upload"
                ? "Upload Drill"
                : activeRunIsLive
                ? "Live Fire Drill"
                : "Recorded Box Run"}
            </Badge>
            <span className="font-mono-tech text-[12px] text-[#A1A1AA]">
              {running ? liveLabel : activeRun?.archive_name || "—"}
            </span>
          </div>
          <div className="flex items-center gap-2.5">
            {running ? (
              <>
                <span className="font-mono-tech tabular-nums text-[11.5px] text-[#A1A1AA]">
                  {(elapsedMs / 1000).toFixed(1)}s · {completedCount}/{STEP_META.length}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={onCancelDrill}
                  className="h-7 px-2 text-[11.5px] text-[#A1A1AA] hover:text-[#F2F4F8]"
                >
                  <X className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Cancel
                </Button>
              </>
            ) : (
              <span className="font-mono-tech text-[11.5px] text-[#8F95A3]">
                {totalMs > 0 ? `total ${totalMs} ms` : ""}
              </span>
            )}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          {STEP_META.map((meta) => {
            const evt = stepsByKey[meta.key];
            const st = evt?.status ?? (inferredActiveKey === meta.key ? "running" : "idle");
            const selected = pinnedStepKey === meta.key;
            return (
              <button
                key={meta.key}
                type="button"
                onClick={() => setPinnedStepKey(pinnedStepKey === meta.key ? null : meta.key)}
                className={`flex flex-col gap-1 rounded-[6px] border px-3 py-2 text-left transition-colors cursor-pointer ${
                  selected
                    ? "border-white/35 bg-[#18181B]"
                    : "border-[#27272A] bg-[#111113] hover:border-white/20"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono-tech text-[10px] text-[#8F95A3]">{meta.idx}</span>
                  <span className="font-mono-tech text-[10px] text-[#8F95A3]">
                    {evt?.elapsed_ms ? `${evt.elapsed_ms} ms` : ""}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <StepIcon status={st} />
                  <span className="text-[12.5px] font-medium text-[#E4E4E7]">{meta.label}</span>
                </div>
              </button>
            );
          })}
        </div>

        <div
          aria-live="polite"
          className="font-mono-tech mt-2.5 flex items-center justify-between gap-3 rounded-[4px] border border-[#27272A] bg-[#111113] px-3.5 py-2 text-[11.5px] text-[#A1A1AA]"
        >
          <span className="truncate">
            {inspectedStep
              ? `[${inspectedStep.step}] ${inspectedStep.detail}`
              : running
              ? "Streaming live events from backstop-ctrl → backstop-drill…"
              : "Click any pipeline step above to inspect its event output."}
          </span>
          {pinnedStepKey && (
            <button
              type="button"
              onClick={() => setPinnedStepKey(null)}
              className="shrink-0 text-[10.5px] text-[#8F95A3] hover:text-[#F2F4F8] cursor-pointer"
            >
              follow latest
            </button>
          )}
        </div>
      </section>

      {/* ==================== UNIFIED VERDICT & 4-TAB INSPECTOR ==================== */}
      <section id="console-inspector" className="border-b border-[#27272A] px-12 py-6 max-sm:px-4">
        <Card className="overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#27272A] bg-[#141417] px-6 py-4 max-sm:px-4">
            <div className="flex min-w-0 items-center gap-3.5">
              {loading && !running ? (
                <Skeleton className="h-6 w-28" />
              ) : (
                <Badge dotColor={verdictDot(running ? "RUNNING" : activeRun?.verdict)}>
                  {running ? "RUNNING" : activeRun?.verdict ?? "—"}
                </Badge>
              )}
              <div className="min-w-0">
                <div className="font-mono-tech truncate text-[13px] font-medium text-[#F2F4F8]">
                  {running ? liveLabel : activeRun?.archive_name || "—"}
                </div>
                {loading && !running ? (
                  <Skeleton className="mt-1 h-3.5 w-48" />
                ) : running ? (
                  <div className="font-mono-tech text-[11px] text-[#8F95A3]">
                    streaming live restore from backstop-drill…
                  </div>
                ) : (
                  <div className="font-mono-tech flex items-center gap-1.5 text-[11px] text-[#8F95A3]">
                    <span className="truncate">
                      sha256: {(activeRun?.archive_sha256 || "").slice(0, 20) || "—"} ·{" "}
                      {formatBytes(activeRun?.archive_bytes)}
                    </span>
                    {activeRun?.archive_sha256 && (
                      <button
                        type="button"
                        aria-label="Copy SHA-256"
                        onClick={() => copyText("sha", activeRun.archive_sha256)}
                        className="text-[#8F95A3] hover:text-[#F2F4F8] cursor-pointer"
                      >
                        {copiedKey === "sha" ? (
                          <Check className="h-3 w-3 text-[#3ECF8E]" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono-tech mr-1 text-[11.5px] text-[#8F95A3]">
                tar -tzf:{" "}
                <span
                  className={
                    running
                      ? "text-[#A1A1AA]"
                      : activeRun?.verdict === "VERIFIED"
                      ? "text-[#3ECF8E]"
                      : activeRun
                      ? "text-[#F87171]"
                      : "text-[#A1A1AA]"
                  }
                >
                  {running ? "pending" : tarLabel}
                </span>
              </span>

              {canPin && activeRun && (
                <Button variant="secondary" size="sm" onClick={() => onPinBaseline(activeRun)}>
                  {isCurrentlyPinned ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-[#3ECF8E]" strokeWidth={1.75} />
                      Pinned as v1
                    </>
                  ) : (
                    <>
                      <Pin className="h-3.5 w-3.5" strokeWidth={1.5} />
                      Pin Baseline
                    </>
                  )}
                </Button>
              )}

              <Button
                variant="outline"
                size="sm"
                disabled={!activeRun || running}
                onClick={() => activeRun && downloadProofFile(activeRun, activeRunIsLive, "json")}
              >
                <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                proof.json
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!activeRun || running}
                onClick={() => activeRun && downloadProofFile(activeRun, activeRunIsLive, "md")}
              >
                <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                proof.md
              </Button>
            </div>
          </div>

          <CardContent className="p-0">
            <Tabs value={inspectorTab} onValueChange={setInspectorTab}>
              <div className="border-b border-[#27272A] px-6 py-2.5 max-sm:px-4">
                <TabsList className="flex-wrap h-auto">
                  <TabsTrigger value="diff">Diff &amp; Verdict</TabsTrigger>
                  <TabsTrigger value="files">Files &amp; SQLite</TabsTrigger>
                  <TabsTrigger value="agent">Verification Script</TabsTrigger>
                  <TabsTrigger value="proof">Proof &amp; Trace</TabsTrigger>
                </TabsList>
              </div>

              <div className="p-6 max-sm:p-4">
                {loading || running ? (
                  <InspectorSkeleton runningLabel={running ? activeRunningLabel : undefined} />
                ) : !activeRun ? (
                  <p className="text-[13px] text-[#8F95A3]">No run selected.</p>
                ) : (
                  <>
                    <TabsContent value="diff">
                      <DiffTab
                        run={activeRun}
                        canPin={canPin}
                        isCurrentlyPinned={isCurrentlyPinned}
                        onPinBaseline={onPinBaseline}
                      />
                    </TabsContent>
                    <TabsContent value="files">
                      <FilesTab run={activeRun} />
                    </TabsContent>
                    <TabsContent value="agent">
                      <AgentTab run={activeRun} onCopy={copyText} copiedKey={copiedKey} />
                    </TabsContent>
                    <TabsContent value="proof">
                      <ProofTab
                        run={activeRun}
                        status={status}
                        onCopy={copyText}
                        copiedKey={copiedKey}
                      />
                    </TabsContent>
                  </>
                )}
              </div>
            </Tabs>
          </CardContent>
        </Card>
      </section>

      {/* ==================== VERIFIED BOX RUN LEDGER ==================== */}
      <section id="ledger" className="px-12 pb-16 pt-8 max-sm:px-4">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-2">
          <div>
            <h2 className="text-[17px] font-semibold tracking-[-0.015em] text-[#F2F4F8]">
              Verified Box Run Ledger
            </h2>
            <p className="mt-0.5 text-[12.5px] text-[#8F95A3]">
              Persisted audits from{" "}
              <code className="font-mono-tech text-[11.5px] text-[#E4E4E7]">Backstop/Inbox</code>{" "}
              with append-only proofs in{" "}
              <code className="font-mono-tech text-[11.5px] text-[#E4E4E7]">Backstop/Proofs</code>
              {status?.box_append_only_http
                ? ` (DELETE HTTP ${status.box_append_only_http})`
                : ""}
              .
            </p>
          </div>
          <span className="font-mono-tech text-[11.5px] text-[#8F95A3]">
            {loading ? "—" : `${runs.length} recorded`}
          </span>
        </div>

        <Card className="overflow-hidden">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>Time (UTC)</TableHead>
                <TableHead>Archive</TableHead>
                <TableHead>Verdict</TableHead>
                <TableHead>Box Proof</TableHead>
                <TableHead>Pinecone</TableHead>
                <TableHead>Agent</TableHead>
                <TableHead className="text-right">Drill Reset</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="font-mono-tech text-[12px]">
              {loading
                ? Array.from({ length: 5 }).map((_, i) => (
                    <TableRow key={i} className="hover:bg-transparent">
                      <TableCell><Skeleton className="h-4 w-28" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-44" /></TableCell>
                      <TableCell><Skeleton className="h-5 w-24" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-28" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-28" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-28" /></TableCell>
                      <TableCell className="text-right"><Skeleton className="ml-auto h-4 w-20" /></TableCell>
                    </TableRow>
                  ))
                : runs.map((r) => {
                    const viewing = !activeRunIsLive && r.run_id === selectedRunId;
                    const rst = r.drill_reset ?? {};
                    return (
                      <TableRow
                        key={r.run_id}
                        onClick={() => {
                          setContrastHealthy(false);
                          onSelectRun(r);
                        }}
                        className={`cursor-pointer ${
                          viewing
                            ? "border-l-2 border-l-[#F2F4F8] bg-white/[0.04]"
                            : ""
                        }`}
                      >
                        <TableCell className="whitespace-nowrap text-[#8F95A3]">
                          {formatTime(r.checked_at_utc)}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-[#F2F4F8]">
                          <div className="flex items-center gap-2">
                            <span>{r.archive_name}</span>
                            {viewing && (
                              <Badge variant="outline" className="text-[10px]">
                                Viewing
                              </Badge>
                            )}
                          </div>
                        </TableCell>
                        <TableCell>
                          <Badge dotColor={verdictDot(r.verdict)}>{r.verdict}</Badge>
                        </TableCell>
                        <TableCell className="text-[#A1A1AA]">
                          {r.box_proof_json_id || "—"}
                        </TableCell>
                        <TableCell className="text-[#A1A1AA]">
                          {shortId(r.pinecone_baseline_id || r.pinecone_incident_id)}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-[#A1A1AA]">
                          {r.agent_source === "meta_muse"
                            ? `${r.agent_model || "meta"} · ${r.agent_latency_ms}ms`
                            : r.agent_source || "—"}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-right text-[#A1A1AA]">
                          {rst.saw_reboot
                            ? `${rst.checkpoint_id} · ${rst.restore_wait_ms ?? 0}ms`
                            : rst.mode || "—"}
                        </TableCell>
                      </TableRow>
                    );
                  })}
            </TableBody>
          </Table>
        </Card>
      </section>
    </div>
  );
}

function InspectorSkeleton({ runningLabel }: { runningLabel?: string }) {
  return (
    <div className="space-y-5">
      {runningLabel && (
        <div className="font-mono-tech flex items-center gap-2 rounded-[4px] border border-[#27272A] bg-[#09090B] px-3 py-2 text-[11.5px] text-[#A1A1AA]">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#D4A75A]" strokeWidth={1.75} />
          <span className="truncate">{runningLabel}</span>
        </div>
      )}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-14 w-full" />
        ))}
      </div>
      <div className="space-y-2">
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-9 w-4/5" />
      </div>
    </div>
  );
}

function IsoFooter({ run }: { run: RunRecord }) {
  const rst = run.drill_reset ?? {};
  const iso = run.drill_isolation ?? {};
  return (
    <div className="font-mono-tech mt-5 flex flex-wrap gap-x-6 gap-y-2 border-t border-[#27272A] pt-4 text-[11px] text-[#8F95A3]">
      <span>egress: <span className="text-[#E4E4E7]">{iso.egress_policy || "—"}</span></span>
      <span>drill keys: <span className="text-[#E4E4E7]">{iso.env_secret_count ?? 0}</span></span>
      <span>checkpoint: <span className="text-[#E4E4E7]">{rst.checkpoint_id || "—"}</span></span>
      <span>
        reboot:{" "}
        <span className="text-[#E4E4E7]">
          {rst.boot_id_before && rst.boot_id_after
            ? `${rst.boot_id_before} → ${rst.boot_id_after} (${rst.restore_wait_ms ?? 0} ms)`
            : rst.mode || "—"}
        </span>
      </span>
    </div>
  );
}

function MetaItem({
  label,
  value,
  dotColor,
  title,
}: {
  label: string;
  value: string;
  dotColor?: "warn";
  title?: string;
}) {
  return (
    <div className="rounded-[4px] bg-[#09090B] px-3 py-2.5" title={title}>
      <div className="font-mono-tech mb-1 text-[10px] uppercase tracking-[0.07em] text-[#8F95A3]">
        {label}
      </div>
      <div className="font-mono-tech flex items-center gap-1.5 break-all text-[12px] text-[#E4E4E7]">
        {dotColor === "warn" && (
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#D4A75A]" aria-hidden="true" />
        )}
        <span>{value}</span>
      </div>
    </div>
  );
}

function DiffTab({
  run,
  canPin,
  isCurrentlyPinned,
  onPinBaseline,
}: {
  run: RunRecord;
  canPin: boolean;
  isCurrentlyPinned: boolean;
  onPinBaseline: (run: RunRecord) => void;
}) {
  const diff = run.structural_diff;
  const isFallback = run.baseline_source === "local_db_fallback";
  const bLabel =
    run.baseline_source === "pinecone"
      ? shortId(run.pinecone_baseline_id)
      : run.baseline_source === "session_baseline"
      ? "pinned session v1"
      : isFallback
      ? "local-db fallback"
      : "none (first version)";

  const rows: Array<{ artifact: string; base: string; curr: string; delta: string; status: string; bad: boolean }> = [];
  if (diff?.has_baseline) {
    for (const [tbl, td] of Object.entries(diff.table_diffs ?? {})) {
      rows.push({
        artifact: tbl,
        base: String(td.baseline),
        curr: String(td.current),
        delta: `${td.delta >= 0 ? "+" : ""}${td.delta} (${Number(td.pct_change).toFixed(1)}%)`,
        status: td.status,
        bad: td.status === "DROP" || td.status === "MISSING",
      });
    }
    for (const f of diff.missing_folders ?? []) {
      rows.push({ artifact: `${f}/`, base: "present", curr: "0 files", delta: "-100.0%", status: "MISSING", bad: true });
    }
    if (diff.file_count_baseline !== null && diff.file_count_baseline !== undefined) {
      const fDelta = (diff.file_count_current ?? 0) - diff.file_count_baseline;
      const fPct = Number(diff.file_count_pct_change ?? 0);
      rows.push({
        artifact: "total_files",
        base: String(diff.file_count_baseline),
        curr: String(diff.file_count_current),
        delta: `${fDelta >= 0 ? "+" : ""}${fDelta} (${fPct.toFixed(1)}%)`,
        status: fPct <= -20 ? "DROP" : "OK",
        bad: fPct <= -20,
      });
    }
  } else {
    for (const [tbl, cnt] of Object.entries(run.snapshot?.tables ?? {})) {
      rows.push({ artifact: tbl, base: "—", curr: String(cnt), delta: "baseline", status: "RECORDED", bad: false });
    }
    if (!rows.length) {
      const fc = run.snapshot?.file_count ?? 0;
      rows.push({ artifact: "total_files", base: "—", curr: String(fc), delta: fc ? "no baseline" : "aborted", status: fc ? "INFO" : "BLOCKED", bad: !fc });
    }
  }

  return (
    <div>
      {canPin && !isCurrentlyPinned && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-[#27272A] bg-[#09090B] px-3.5 py-2.5">
          <span className="font-ui text-[12.5px] text-[#A1A1AA]">
            Pin this v1 snapshot as your Session Baseline, then upload a modified v2 archive to test silent rot detection.
          </span>
          <Button variant="secondary" size="sm" onClick={() => onPinBaseline(run)}>
            <Pin className="h-3.5 w-3.5" strokeWidth={1.5} />
            Pin as v1 Baseline
          </Button>
        </div>
      )}

      <div className="mb-5 grid grid-cols-2 gap-2.5 md:grid-cols-4">
        <MetaItem label="Mode" value={run.mode || "—"} />
        <MetaItem label="Backup Series" value={run.backup_series || "—"} />
        <MetaItem
          label="Baseline Source"
          value={bLabel}
          dotColor={isFallback ? "warn" : undefined}
          title={isFallback ? "Pinecone unavailable; fell back to local SQLite baseline" : undefined}
        />
        <MetaItem label="Baseline Updated" value={run.baseline_updated ? "true (Pinecone)" : "false"} />
      </div>

      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>Artifact</TableHead>
            <TableHead className="text-right">Baseline</TableHead>
            <TableHead className="text-right">Restored</TableHead>
            <TableHead className="text-right">Delta</TableHead>
            <TableHead>Status</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody className="font-mono-tech text-[12px]">
          {rows.map((r) => (
            <TableRow key={r.artifact} className="hover:bg-transparent">
              <TableCell className="text-[#E4E4E7]">{r.artifact}</TableCell>
              <TableCell className="text-right text-[#A1A1AA]">{r.base}</TableCell>
              <TableCell className="text-right text-[#F2F4F8]">{r.curr}</TableCell>
              <TableCell className={`text-right ${r.bad ? "text-[#F87171]" : "text-[#3ECF8E]"}`}>
                {r.delta}
              </TableCell>
              <TableCell>
                <Badge dotColor={r.bad ? "fail" : "pass"}>{r.status}</Badge>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>

      <ul className="mt-4 space-y-1.5 text-[12.5px] text-[#A1A1AA]">
        {(run.reasons ?? []).map((reason, i) => (
          <li key={i} className="flex items-start gap-2">
            <span className="mt-2 h-1 w-1 shrink-0 rounded-full bg-[#8F95A3]" />
            <span>{reason}</span>
          </li>
        ))}
      </ul>

      <IsoFooter run={run} />
    </div>
  );
}

function FilesTab({ run }: { run: RunRecord }) {
  const files = run.unpacked_files ?? [];
  const alarms = run.security_alarms ?? [];
  const sqlReports = run.sqlite_reports ?? [];
  const [filterQuery, setFilterQuery] = useState("");

  useEffect(() => {
    setFilterQuery("");
  }, [run.archive_sha256]);

  const showFilter = files.length > 8;
  const trimmed = filterQuery.trim().toLowerCase();
  const visibleFiles = trimmed
    ? files.filter((f) => f.path.toLowerCase().includes(trimmed))
    : files;

  return (
    <div>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div>
          <div className="font-mono-tech mb-2.5 flex items-center justify-between text-[11px] uppercase tracking-[0.07em] text-[#8F95A3]">
            <span>Unpacked Files</span>
            <span>
              {showFilter && trimmed
                ? `${visibleFiles.length} / ${files.length}`
                : files.length || run.snapshot?.file_count || 0}
            </span>
          </div>
          {showFilter && (
            <div className="relative mb-2.5">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#7D8492]"
                strokeWidth={1.5}
              />
              <input
                type="text"
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                placeholder="Filter paths…"
                aria-label="Filter unpacked file paths"
                className="font-mono-tech h-8 w-full rounded-[4px] border border-[#27272A] bg-[#09090B] pl-8 pr-3 text-[12px] text-[#E4E4E7] placeholder:text-[#7D8492] focus:border-white/30 focus:outline-none"
              />
            </div>
          )}
          {files.length > 0 ? (
            <div className="max-h-80 overflow-auto rounded-[6px] bg-[#09090B]">
              <Table>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead>Path</TableHead>
                    <TableHead className="text-right">Size</TableHead>
                    <TableHead>SHA-256</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody className="font-mono-tech text-[11.5px]">
                  {visibleFiles.map((f) => (
                    <TableRow key={f.path} className="hover:bg-transparent">
                      <TableCell className="text-[#E4E4E7]">{f.path}</TableCell>
                      <TableCell className="whitespace-nowrap text-right text-[#A1A1AA]">
                        {formatBytes(f.size ?? f.bytes)}
                      </TableCell>
                      <TableCell className="text-[#8F95A3]">
                        {(f.sha256 || "").slice(0, 12) || "—"}
                      </TableCell>
                    </TableRow>
                  ))}
                  {visibleFiles.length === 0 && (
                    <TableRow className="hover:bg-transparent">
                      <TableCell colSpan={3} className="py-6 text-center text-[#8F95A3]">
                        No paths match “{filterQuery}”.
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          ) : alarms.length > 0 ? (
            <div className="space-y-2 rounded-[6px] bg-[#09090B] p-4 font-mono-tech text-[12px]">
              <div className="text-[#A1A1AA]">Extraction aborted before writing files:</div>
              {alarms.map((a, i) => (
                <div key={i} className="text-[#F87171]">
                  {a.code}: {a.detail}
                </div>
              ))}
            </div>
          ) : (
            <div className="rounded-[6px] bg-[#09090B] p-4 text-[12.5px] text-[#8F95A3]">
              Older Box records store aggregate counts only ({run.snapshot?.file_count ?? 0} files). Run a live drill or upload to view full extracted manifests.
            </div>
          )}
        </div>

        <div>
          <div className="font-mono-tech mb-2.5 flex items-center justify-between text-[11px] uppercase tracking-[0.07em] text-[#8F95A3]">
            <span>SQLite Inspection (Read-Only)</span>
            <span>{sqlReports.length} DB</span>
          </div>
          {sqlReports.length > 0 ? (
            <div className="max-h-80 space-y-4 overflow-auto rounded-[6px] bg-[#09090B] p-4">
              {sqlReports.map((sr) => (
                <div key={sr.path}>
                  <div className="font-mono-tech mb-2 flex flex-wrap items-center justify-between gap-2 text-[12px]">
                    <span className="font-medium text-[#F2F4F8]">{sr.path}</span>
                    <Badge dotColor={sr.ok ? "pass" : "fail"}>
                      {sr.integrity_check || sr.error || "failed"}
                    </Badge>
                  </div>
                  {sr.tables && Object.keys(sr.tables).length > 0 ? (
                    <Table>
                      <TableHeader>
                        <TableRow className="hover:bg-transparent">
                          <TableHead>Table</TableHead>
                          <TableHead className="text-right">Rows</TableHead>
                          <TableHead>Columns</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody className="font-mono-tech text-[11.5px]">
                        {Object.entries(sr.tables).map(([tname, info]) => (
                          <TableRow key={tname} className="hover:bg-transparent">
                            <TableCell className="text-[#E4E4E7]">{tname}</TableCell>
                            <TableCell className="text-right text-[#F2F4F8]">
                              {info.row_count}
                            </TableCell>
                            <TableCell className="text-[#8F95A3]">
                              {(info.columns || []).join(", ")}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  ) : (
                    <p className="font-mono-tech text-[11.5px] text-[#8F95A3]">
                      {sr.error || "No user tables found."}
                    </p>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="rounded-[6px] bg-[#09090B] p-4 text-[12.5px] text-[#8F95A3]">
              No SQLite databases detected inside this archive.
            </div>
          )}
        </div>
      </div>
      <IsoFooter run={run} />
    </div>
  );
}

function AgentTab({
  run,
  onCopy,
  copiedKey,
}: {
  run: RunRecord;
  onCopy: (key: string, text: string) => void;
  copiedKey: string | null;
}) {
  const usage = run.agent_usage ?? {};
  const reasoning = usage.completion_tokens_details?.reasoning_tokens;
  const script = run.agent_script || "# Script skipped (archive blocked or corrupt before execution).";
  const output = run.agent_stdout || run.agent_stderr || "(no output)";

  return (
    <div>
      <div className="mb-5 grid grid-cols-2 gap-2.5 md:grid-cols-4">
        <MetaItem label="Source" value={run.agent_source || "—"} />
        <MetaItem label="Model" value={run.agent_model || "deterministic"} />
        <MetaItem label="Latency" value={`${run.agent_latency_ms ?? 0} ms`} />
        <MetaItem
          label="Tokens (Total / Reasoning)"
          value={`${usage.total_tokens ?? "—"} / ${reasoning ?? "—"}`}
        />
      </div>

      <div className="mb-2 flex items-center justify-between">
        <span className="font-mono-tech text-[10.5px] uppercase tracking-[0.07em] text-[#8F95A3]">
          Verification Script (python3 -I)
        </span>
        <button
          type="button"
          onClick={() => onCopy("script", script)}
          className="inline-flex items-center gap-1 text-[11.5px] text-[#A1A1AA] hover:text-[#F2F4F8] cursor-pointer"
        >
          {copiedKey === "script" ? <Check className="h-3.5 w-3.5 text-[#3ECF8E]" /> : <Copy className="h-3.5 w-3.5" />}
          {copiedKey === "script" ? "Copied" : "Copy"}
        </button>
      </div>
      <div className="font-mono-tech max-h-72 overflow-auto rounded-[6px] bg-[#09090B] p-4 text-[11.5px] leading-relaxed text-[#E4E4E7]">
        {script.split("\n").map((line, i) => (
          <div key={i} className="flex gap-4 whitespace-pre">
            <span className="w-6 shrink-0 select-none text-right text-[#7D8492]">
              {i + 1}
            </span>
            <span>{line || " "}</span>
          </div>
        ))}
      </div>

      <div className="font-mono-tech mb-2 mt-5 text-[10.5px] uppercase tracking-[0.07em] text-[#8F95A3]">
        Execution Stdout (exit {run.agent_exit_code ?? "—"})
      </div>
      <pre className="font-mono-tech max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-[6px] bg-[#09090B] p-4 text-[11.5px] leading-relaxed text-[#A1A1AA]">
        {output}
      </pre>

      <IsoFooter run={run} />
    </div>
  );
}

function ProofTab({
  run,
  status,
  onCopy,
  copiedKey,
}: {
  run: RunRecord;
  status: StatusPayload | null;
  onCopy: (key: string, text: string) => void;
  copiedKey: string | null;
}) {
  const probeLabel = status?.box_append_only_http
    ? `DELETE → HTTP ${status.box_append_only_http} (${status.box_append_only_enforced ? "denied" : "allowed"})`
    : "unprobed";
  const proofJson = JSON.stringify(run.proof_certificate ?? {}, null, 2);

  return (
    <div>
      <div className="mb-5 grid grid-cols-2 gap-2.5 md:grid-cols-4">
        <MetaItem label="Box Source ID" value={run.box_source_file_id || "local / upload"} />
        <MetaItem label="Box Proof JSON ID" value={run.box_proof_json_id || "download locally"} />
        <MetaItem label="Box Proof MD ID" value={run.box_proof_md_id || "download locally"} />
        <MetaItem label="Append-Only Probe" value={probeLabel} />
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div>
          <div className="font-mono-tech mb-2.5 text-[10.5px] uppercase tracking-[0.07em] text-[#8F95A3]">
            6-Step Trace
          </div>
          <div className="rounded-[6px] bg-[#09090B]">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead>Step</TableHead>
                  <TableHead>State</TableHead>
                  <TableHead className="text-right">ms</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="font-mono-tech text-[11.5px]">
                {(run.steps ?? []).map((s) => (
                  <TableRow key={s.step} className="hover:bg-transparent">
                    <TableCell className="text-[#E4E4E7]">{s.step}</TableCell>
                    <TableCell>
                      <Badge
                        dotColor={
                          s.status === "ok"
                            ? "pass"
                            : s.status === "fail" || s.status === "blocked"
                            ? "fail"
                            : s.status === "warn"
                            ? "warn"
                            : "muted"
                        }
                      >
                        {s.status}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right text-[#A1A1AA]">{s.elapsed_ms ?? 0}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>

        <div>
          <div className="mb-2.5 flex items-center justify-between">
            <span className="font-mono-tech text-[10.5px] uppercase tracking-[0.07em] text-[#8F95A3]">
              Proof Certificate JSON (v1.0)
            </span>
            <button
              type="button"
              onClick={() => onCopy("proof_json", proofJson)}
              className="inline-flex items-center gap-1 text-[11.5px] text-[#A1A1AA] hover:text-[#F2F4F8] cursor-pointer"
            >
              {copiedKey === "proof_json" ? (
                <Check className="h-3.5 w-3.5 text-[#3ECF8E]" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              {copiedKey === "proof_json" ? "Copied" : "Copy"}
            </button>
          </div>
          <pre className="font-mono-tech max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-[6px] bg-[#09090B] p-4 text-[11px] leading-relaxed text-[#A1A1AA]">
            {proofJson}
          </pre>
        </div>
      </div>

      <IsoFooter run={run} />
    </div>
  );
}
