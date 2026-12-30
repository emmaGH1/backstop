import { useRef, useState, type DragEvent } from "react";
import {
  Archive,
  ChevronRight,
  Database,
  Download,
  GitCompare,
  HardDrive,
  Lock,
  Plus,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Upload,
  UploadCloud,
} from "lucide-react";
import { AmbientCanvas } from "@/components/AmbientCanvas";
import { BackstopMark } from "@/components/BackstopMark";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatTime, isValidArchiveName, MAX_UPLOAD_BYTES, shortId } from "@/lib/api";
import type { RunRecord, StatusPayload } from "@/types";

interface LandingPageProps {
  status: StatusPayload | null;
  runs: RunRecord[];
  loading: boolean;
  onNavigate: (route: "landing" | "console", opts?: { mode?: "builtin" | "upload"; scrollTo?: string }) => void;
  onQuickDrill: (scenario: string) => void;
  onOpenRun: (runId: string) => void;
  onDropArchive: (file: File) => void;
}

function InlineCode({ children }: { children: React.ReactNode }) {
  return (
    <code className="rounded-[4px] border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 text-[#E4E4E7]">
      {children}
    </code>
  );
}

const CAPABILITIES: Array<{
  icon: typeof ShieldAlert;
  title: string;
  desc: React.ReactNode;
}> = [
  { icon: ShieldAlert, title: "Zip-Slip Guard", desc: "Blocks path traversal, absolute paths, and symlink escapes before extraction." },
  { icon: Archive, title: "Archive Bomb Caps", desc: "Enforces byte and member limits while streaming inside scratch storage." },
  { icon: Database, title: "Read-Only SQLite", desc: <>Runs <InlineCode>PRAGMA integrity_check</InlineCode> and exact row counts without mutating data.</> },
  { icon: Lock, title: "Credential Canaries", desc: <>Monitors decoy token files during <InlineCode>python3 -I</InlineCode> execution for exfiltration.</> },
  { icon: GitCompare, title: "Session v1 → v2 Diff", desc: "Pin a healthy upload client-side to catch silent row drops in v2." },
  { icon: HardDrive, title: "Pinecone Baselines", desc: "Indexes only verified snapshots so failed runs never poison future diffs." },
  { icon: ShieldCheck, title: "Deterministic Policy", desc: "Code assigns VERIFIED, SILENT_ROT, CORRUPT, or QUARANTINED verdicts." },
  { icon: RotateCcw, title: "Checkpoint Wipe", desc: <>Restores the drill Sprite after each run and confirms a fresh <InlineCode>boot_id</InlineCode>.</> },
];

function verdictDot(verdict: string): "pass" | "warn" | "fail" | "muted" {
  if (verdict === "VERIFIED") return "pass";
  if (verdict === "SILENT_ROT" || verdict === "CORRUPT" || verdict === "QUARANTINED") return "fail";
  return "muted";
}

function SpacerBand() {
  return (
    <div className="spacer-band" aria-hidden="true">
      <span className="crosshair -left-[5px] -top-[5px]" />
      <span className="crosshair -right-[5px] -top-[5px]" />
      <span className="crosshair -left-[5px] -bottom-[5px]" />
      <span className="crosshair -right-[5px] -bottom-[5px]" />
    </div>
  );
}

function WindowDots({ title, badge }: { title: string; badge?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-white/[0.08] bg-[#0B0C10] px-4 py-2.5">
      <div className="flex shrink-0 items-center gap-1.5" aria-hidden="true">
        <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
        <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
        <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
      </div>
      <span className="font-mono-tech min-w-0 flex-1 truncate text-[11.5px] text-[#8F95A3]">
        {title}
      </span>
      {badge}
    </div>
  );
}

export function LandingPage({
  status,
  runs,
  loading,
  onNavigate,
  onQuickDrill,
  onOpenRun,
  onDropArchive,
}: LandingPageProps) {
  const [activeWalk, setActiveWalk] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [dropError, setDropError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const rotRun = runs.find((r) => r.verdict === "SILENT_ROT") ?? runs[0] ?? null;
  const healthyRun = runs.find((r) => r.verdict === "VERIFIED") ?? runs[0] ?? null;
  const museRun = runs.find((r) => r.agent_source === "meta_muse") ?? rotRun;

  const handleFile = (file: File | undefined) => {
    setDropError(null);
    if (!file) return;
    if (!isValidArchiveName(file.name)) {
      setDropError(`Unsupported type: ${file.name}. Allowed: .zip, .tar.gz, .tgz, .tar`);
      return;
    }
    if (file.size === 0 || file.size > MAX_UPLOAD_BYTES) {
      setDropError("Archive must be between 1 B and 5 MiB.");
      return;
    }
    onDropArchive(file);
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    handleFile(e.dataTransfer.files?.[0]);
  };

  return (
    <div>
      {/* ==================== BAND 1: CLEAN CENTERED HERO ==================== */}
      <section className="relative overflow-hidden bg-[#0E0F12] px-12 pb-20 pt-24 max-sm:px-4 max-sm:pb-14 max-sm:pt-16">
        <div className="mx-auto mb-14 max-w-[680px] text-center">
          <h1 className="font-serif-display mb-6 text-[clamp(36px,4.8vw,56px)] font-normal leading-[1.08] tracking-[-0.02em] text-[#F2F4F8]">
            Verify every backup
            <br />
            before you need it.
          </h1>
          <p className="font-mono-tech mx-auto max-w-[600px] text-[13.5px] leading-[1.72] text-[#8F95A3]">
            <InlineCode>tar -tzf</InlineCode> exits <InlineCode>0</InlineCode> even when half your database is gone. Backstop restores archives inside an isolated microVM, diffs every table against verified baselines, and writes an immutable proof certificate.
          </p>
          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <Button size="lg" onClick={() => onNavigate("console", { mode: "builtin" })}>
              Open Console
            </Button>
            <Button
              variant="outline"
              size="lg"
              onClick={() => onNavigate("console", { mode: "upload" })}
            >
              <Upload className="h-4 w-4" strokeWidth={1.5} />
              Test an Archive
              <kbd className="font-mono-tech ml-0.5 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[4px] border border-white/15 bg-white/[0.04] px-1 text-[10px] text-[#8F95A3]">
                U
              </kbd>
            </Button>
          </div>
        </div>

        {/* Wide app window framed over recessed ambient dot-matrix stage */}
        <div className="relative mx-auto max-w-[960px] overflow-hidden rounded-[10px] border border-white/[0.08] bg-[#0B0C10] p-4 sm:p-6">
          <AmbientCanvas variant="hero" />
          <div className="relative z-10 overflow-hidden rounded-[8px] border border-white/[0.15] bg-[#13151B] shadow-[0_24px_64px_rgba(0,0,0,0.48)]">
            <WindowDots
              title={loading || !rotRun ? "Loading recorded backup run…" : rotRun.archive_name}
              badge={
                loading || !rotRun ? (
                  <Skeleton className="h-5 w-24" />
                ) : (
                  <Badge dotColor={verdictDot(rotRun.verdict)}>{rotRun.verdict}</Badge>
                )
              }
            />
            <div className="grid grid-cols-1 md:grid-cols-[0.92fr_1.08fr]">
              <div className="border-b border-white/[0.08] bg-[#0B0C10]/55 p-6 md:border-b-0 md:border-r">
                <div className="font-mono-tech mb-3 text-[10.5px] uppercase tracking-[0.08em] text-[#626775]">
                  Standard Check
                </div>
                {loading || !rotRun ? (
                  <div className="space-y-3">
                    <Skeleton className="h-4 w-3/4" />
                    <Skeleton className="h-4 w-1/2" />
                    <Skeleton className="h-4 w-2/3" />
                    <Skeleton className="h-4 w-1/2" />
                  </div>
                ) : (
                  <div className="font-mono-tech space-y-2.5 text-[12px] leading-[1.75]">
                    <div>
                      <span className="text-[#626775]">$ </span>
                      tar -tzf {rotRun.archive_name}
                    </div>
                    <div className="text-[#3ECF8E]">→ exit code 0 (OK)</div>
                    <div className="pt-1 text-[#626775]">PRAGMA integrity_check</div>
                    <div className="text-[#3ECF8E]">
                      {(rotRun.sqlite_reports || []).every((s) => s.ok)
                        ? "→ ok (no corruption reported)"
                        : "→ sqlite integrity error"}
                    </div>
                  </div>
                )}
              </div>

              <div className="p-6">
                <div className="font-mono-tech mb-3 text-[10.5px] uppercase tracking-[0.08em] text-[#626775]">
                  Backstop X-Ray Diff
                </div>
                {loading || !rotRun ? (
                  <div className="space-y-2.5">
                    <Skeleton className="h-8 w-full" />
                    <Skeleton className="h-8 w-full" />
                    <Skeleton className="h-8 w-4/5" />
                  </div>
                ) : (
                  <HeroDiffList run={rotRun} />
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.08] bg-[#0B0C10] px-5 py-3 font-mono-tech text-[11.5px]">
              <span className="text-[#626775]">
                {loading || !rotRun
                  ? "checking live drill isolation…"
                  : `drill: ${rotRun.drill_isolation?.env_secret_count ?? 0} env keys · cp ${
                      rotRun.drill_reset?.checkpoint_id || "—"
                    } · reboot ${rotRun.drill_reset?.restore_wait_ms ?? 0} ms`}
              </span>
              <button
                type="button"
                onClick={() => onQuickDrill("silent_rot")}
                className="font-mono-tech inline-flex items-center gap-1 text-[12px] text-[#6C9EFF] hover:underline cursor-pointer"
              >
                Run this drill live
                <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.5} />
              </button>
            </div>
          </div>
        </div>
      </section>

      <SpacerBand />

      {/* ==================== BAND 2: MODULE 1 (ZED DELTA LAYOUT) ==================== */}
      <section id="how-it-works" className="bg-[#121419]">
        <div className="flex flex-wrap items-end justify-between gap-6 border-b border-white/[0.08] px-12 pb-11 pt-14 max-sm:px-4 max-sm:py-10">
          <div className="max-w-[560px]">
            <div className="font-mono-tech mb-3.5 inline-flex items-center gap-2 text-[10.5px] uppercase tracking-[0.1em] text-[#8F95A3]">
              <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.5} />
              Isolated Restore
            </div>
            <h2 className="font-serif-display mb-3 text-[clamp(28px,3vw,36px)] font-normal leading-[1.16] tracking-[-0.015em] text-[#F2F4F8]">
              Built for untrusted backups
            </h2>
            <p className="font-mono-tech text-[13px] leading-[1.7] text-[#8F95A3]">
              Untrusted archives and verification scripts never run next to your API grants. Every restore executes inside an egress-locked microVM wiped back to a clean checkpoint.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <Button
              variant="outline"
              size="sm"
              onClick={() => onNavigate("console", { scrollTo: "ledger" })}
            >
              Inspect Box Ledger
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => onNavigate("console", { mode: "builtin" })}
            >
              Open Console
              <kbd className="font-mono-tech inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[4px] border border-white/15 bg-white/[0.04] px-1 text-[10px] text-[#8F95A3]">
                C
              </kbd>
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 border-b border-white/[0.08] lg:grid-cols-[0.4fr_0.6fr]">
          <div className="flex flex-col border-b border-white/[0.08] lg:border-b-0 lg:border-r">
            {[
              {
                title: "Catch Silent Data Loss",
                desc: "Valid archives often pass exit-code checks while silently dropping rows or folders. Backstop diffs every SQLite table and directory against verified Pinecone baselines.",
                cta: "Run live drill",
                action: () => onQuickDrill("silent_rot"),
              },
              {
                title: "Two-Sprite Privilege Boundary",
                desc: <>The control Sprite holds scoped connector grants. The drill Sprite has zero connectors, zero env keys, and host-enforced <InlineCode>deny *</InlineCode> egress.</>,
                cta: "Open Console",
                action: () => onNavigate("console", { mode: "builtin" }),
              },
              {
                title: "Append-Only Box Proofs",
                desc: <>Backups in <InlineCode>Backstop/Inbox</InlineCode> are never modified or deleted. Each run writes immutable JSON and Markdown receipts into <InlineCode>Backstop/Proofs</InlineCode>.</>,
                cta: "View recorded proofs",
                action: () => onNavigate("console", { scrollTo: "ledger" }),
              },
              {
                title: "Checkpoint Reboot Reset",
                desc: <>After every run, <InlineCode>backstop-drill</InlineCode> restores its clean disk checkpoint and waits until a fresh <InlineCode>boot_id</InlineCode> responds on <InlineCode>/health</InlineCode>.</>,
                cta: "Inspect reboot trace",
                action: () => onNavigate("console", { mode: "builtin" }),
              },
            ].map((item, idx) => {
              const active = idx === activeWalk;
              return (
                <div
                  key={item.title}
                  className={`border-b border-white/[0.08] transition-colors last:border-b-0 ${
                    active ? "flex-1 bg-white/[0.02]" : "hover:bg-white/[0.02]"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setActiveWalk(idx)}
                    aria-expanded={active}
                    className={`flex w-full items-center justify-between gap-3 text-left cursor-pointer ${
                      active
                        ? "px-12 pb-3 pt-8 max-sm:px-4"
                        : "px-12 py-5 max-sm:px-4"
                    }`}
                  >
                    <span
                      className={`font-serif-display font-normal leading-[1.3] ${
                        active ? "text-[20px] text-[#F2F4F8]" : "text-[16.5px] text-[#8F95A3]"
                      }`}
                    >
                      {item.title}
                    </span>
                    {!active && (
                      <Plus className="h-4 w-4 shrink-0 text-[#626775]" strokeWidth={1.5} />
                    )}
                  </button>
                  {active && (
                    <div className="px-12 pb-8 max-sm:px-4">
                      <p className="font-mono-tech mb-4 text-[12.5px] leading-[1.72] text-[#8F95A3]">
                        {item.desc}
                      </p>
                      <button
                        type="button"
                        onClick={item.action}
                        className="font-mono-tech inline-flex items-center gap-1 text-[12.5px] text-[#6C9EFF] hover:underline cursor-pointer"
                      >
                        {item.cta}
                        <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.5} />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="relative flex items-center justify-center overflow-hidden bg-[#0B0C10] p-12 max-sm:px-4 max-sm:py-8">
            <AmbientCanvas variant="warm" />
            <div className="relative z-10 w-full overflow-hidden rounded-[8px] border border-white/[0.15] bg-[#161820] shadow-[0_20px_56px_rgba(0,0,0,0.45)]">
              <WalkthroughWindow
                idx={activeWalk}
                loading={loading}
                status={status}
                rotRun={rotRun}
                museRun={museRun}
              />
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3">
          {[
            {
              title: "Control Sprite",
              desc: "Orchestrates Box pulls, Pinecone baseline queries, Meta Muse codegen, and deterministic policy verdicts with zero raw keys in env.",
            },
            {
              title: "Drill Sprite",
              desc: <>Unpacks archives safely, inspects SQLite read-only, runs <InlineCode>python3 -I</InlineCode> under decoy canaries, and wipes back to checkpoint after each job.</>,
            },
            {
              title: "Proof Ledger",
              desc: "Stores SHA-256 digests, structural diffs, and append-only JSON/Markdown receipts in Box alongside a local SQLite run log.",
            },
          ].map((c, i) => (
            <div
              key={c.title}
              className={`border-b border-white/[0.08] px-12 py-8 max-sm:px-4 md:border-b-0 ${
                i < 2 ? "md:border-r" : ""
              }`}
            >
              <h3 className="font-serif-display mb-2.5 text-[17px] font-normal text-[#F2F4F8]">
                {c.title}
              </h3>
              <p className="font-mono-tech text-[12px] leading-[1.68] text-[#8F95A3]">
                {c.desc}
              </p>
            </div>
          ))}
        </div>
      </section>

      <SpacerBand />

      {/* ==================== BAND 3: MODULE 2 (SANDBOX & 2x4 GRID) ==================== */}
      <section className="bg-[#121419]">
        <div className="flex flex-wrap items-end justify-between gap-6 border-b border-white/[0.08] px-12 pb-11 pt-14 max-sm:px-4 max-sm:py-10">
          <div className="max-w-[560px]">
            <div className="font-mono-tech mb-3.5 inline-flex items-center gap-2 text-[10.5px] uppercase tracking-[0.1em] text-[#8F95A3]">
              <UploadCloud className="h-3.5 w-3.5" strokeWidth={1.5} />
              Sandbox &amp; Data Model
            </div>
            <h2 className="font-serif-display mb-3 text-[clamp(28px,3vw,36px)] font-normal leading-[1.16] tracking-[-0.015em] text-[#F2F4F8]">
              Inspect your own archive
            </h2>
            <p className="font-mono-tech text-[13px] leading-[1.7] text-[#8F95A3]">
              Drop any <InlineCode>.zip</InlineCode>, <InlineCode>.tar.gz</InlineCode>, or <InlineCode>.tar</InlineCode> up to 5 MiB. Public uploads stay isolated to <InlineCode>backstop-drill</InlineCode> with zero Box writes or database clutter.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <Button variant="outline" size="sm" asChild>
              <a href="/api/samples/life-ledger-w2-silent-rot.tar.gz">
                <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                Download Sample
              </a>
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => onNavigate("console", { mode: "upload" })}
            >
              Upload in Console
              <kbd className="font-mono-tech inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[4px] border border-white/15 bg-white/[0.04] px-1 text-[10px] text-[#8F95A3]">
                U
              </kbd>
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 border-b border-white/[0.08] lg:grid-cols-[0.4fr_0.6fr]">
          <div className="flex flex-col justify-between gap-6 border-b border-white/[0.08] px-12 py-9 max-sm:px-4 lg:border-b-0 lg:border-r">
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
              className={`flex cursor-pointer flex-col items-center justify-center gap-2.5 rounded-[6px] border border-dashed px-6 py-8 text-center transition-colors ${
                dragOver
                  ? "border-[#F2F4F8] bg-white/[0.04]"
                  : "border-white/20 bg-[#0B0C10] hover:border-white/35"
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".zip,.tar,.tgz,.tar.gz,.gz"
                className="hidden"
                onChange={(e) => {
                  handleFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              <UploadCloud className="h-5 w-5 text-[#8F95A3]" strokeWidth={1.5} />
              <div className="font-serif-display text-[16px] text-[#F2F4F8]">
                Drop an archive to restore live
              </div>
              <div className="font-mono-tech text-[11px] text-[#626775]">
                .zip · .tar.gz · .tgz · .tar — max 5 MiB
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-1"
                onClick={(e) => {
                  e.stopPropagation();
                  fileInputRef.current?.click();
                }}
              >
                Choose Archive
              </Button>
            </div>
            {dropError && (
              <p className="font-mono-tech text-[11.5px] text-[#F87171]">{dropError}</p>
            )}

            <div className="space-y-2.5">
              <div className="font-mono-tech text-[11px] text-[#626775]">
                Verify locally with{" "}
                <code className="rounded-[4px] border border-white/[0.08] bg-white/[0.04] px-1 py-0.5 text-[#D4D4D8]">
                  tar -tzf
                </code>
              </div>
              <div className="flex flex-wrap gap-2">
                {[
                  ["life-ledger-w1.tar.gz", "w1 healthy"],
                  ["life-ledger-w2-silent-rot.tar.gz", "w2 silent rot"],
                  ["notes-vault-corrupt.zip", "corrupt zip"],
                  ["plugin-backup-zipslip.tar.gz", "zip-slip"],
                ].map(([file, label]) => (
                  <a
                    key={file}
                    href={`/api/samples/${file}`}
                    className="font-mono-tech inline-flex items-center gap-1.5 rounded-[4px] border border-white/15 px-2.5 py-1 text-[11px] text-[#8F95A3] transition-colors hover:border-white/30 hover:text-[#F2F4F8]"
                  >
                    {label}
                    <Download className="h-3 w-3" strokeWidth={1.5} />
                  </a>
                ))}
              </div>
            </div>
          </div>

          <div className="relative flex items-center justify-center overflow-hidden bg-[#0B0C10] p-12 max-sm:px-4 max-sm:py-8">
            <AmbientCanvas variant="cool" />
            <div className="relative z-10 w-full overflow-hidden rounded-[8px] border border-white/[0.15] bg-[#161820] shadow-[0_20px_56px_rgba(0,0,0,0.45)]">
              <SchemaWindow loading={loading} run={healthyRun} />
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4">
          {CAPABILITIES.map((cap, idx) => {
            const Icon = cap.icon;
            const isBottomRow = idx >= 4;
            const isLastColDesktop = (idx + 1) % 4 === 0;
            return (
              <div
                key={cap.title}
                className={`border-b border-white/[0.08] px-8 py-8 max-sm:px-4 lg:[&:nth-child(4n+1)]:pl-12 lg:[&:nth-child(4n)]:pr-12 ${
                  !isLastColDesktop ? "lg:border-r" : ""
                } ${isBottomRow ? "lg:border-b-0" : ""}`}
              >
                <div className="mb-2.5 flex items-center gap-2">
                  <Icon className="h-4 w-4 shrink-0 text-[#71717A]" strokeWidth={1.5} />
                  <h3 className="font-serif-display text-[16.5px] font-normal text-[#F2F4F8]">
                    {cap.title}
                  </h3>
                </div>
                <p className="font-mono-tech text-[12px] leading-[1.68] text-[#8F95A3]">
                  {cap.desc}
                </p>
              </div>
            );
          })}
        </div>
      </section>

      <SpacerBand />

      {/* ==================== BAND 4: LIVE VERIFIED ACTIVITY & TELEMETRY ==================== */}
      <section className="relative overflow-hidden bg-[#0E0F12]">
        <AmbientCanvas variant="telemetry" />
        <div className="relative z-10">
          <div className="flex flex-wrap items-end justify-between gap-4 border-b border-white/[0.08] px-12 pb-8 pt-14 max-sm:px-4">
            <div>
              <h2 className="font-serif-display mb-2 text-[clamp(24px,2.8vw,32px)] font-normal text-[#F2F4F8]">
                Recorded live runs
              </h2>
              <p className="font-mono-tech text-[12.5px] text-[#8F95A3]">
                Real snapshots fetched from{" "}
                <code className="rounded-[4px] border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 text-[#E4E4E7]">
                  /api/status
                </code>{" "}
                and{" "}
                <code className="rounded-[4px] border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 text-[#E4E4E7]">
                  /api/runs
                </code>
                . Click any run to open it in the Console.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate("console", { scrollTo: "ledger" })}
              className="font-mono-tech inline-flex items-center gap-1 text-[12px] text-[#6C9EFF] hover:underline cursor-pointer"
            >
              View full ledger
              <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.5} />
            </button>
          </div>

          <div className="grid grid-cols-2 border-b border-white/[0.08] md:grid-cols-4">
            {[
              {
                label: "Box Runs Recorded",
                value: status ? String(status.counts.total_runs) : null,
                sub: "persisted in SQLite",
              },
              {
                label: "Silent Rot Caught",
                value: status ? String(status.counts.silent_rot) : null,
                sub: "missed by tar -tzf",
              },
              {
                label: status?.box_append_only_http
                  ? `Proofs (DELETE ${status.box_append_only_http})`
                  : "Append-Only Proofs",
                value: status ? String(status.counts.box_proofs_uploaded) : null,
                sub: "JSON + MD in Box",
              },
              {
                label: "Drill Isolation",
                value: status?.drill?.ok
                  ? `${status.drill.env_secret_count ?? 0} keys`
                  : null,
                sub: status?.drill?.checkpoint_id
                  ? `checkpoint ${status.drill.checkpoint_id}`
                  : "deny * egress",
              },
            ].map((stat, i) => (
              <div
                key={stat.label}
                className={`px-12 py-7 max-sm:px-4 md:border-b-0 ${
                  i < 2 ? "max-md:border-b max-md:border-white/[0.08]" : ""
                } ${i < 3 ? "md:border-r md:border-white/[0.08]" : ""} ${
                  i % 2 === 0 ? "max-md:border-r max-md:border-white/[0.08]" : ""
                }`}
              >
                <div className="font-mono-tech mb-2 text-[10.5px] uppercase tracking-[0.07em] text-[#71717A]">
                  {stat.label}
                </div>
                {stat.value === null ? (
                  <Skeleton className="mb-1.5 h-7 w-16" />
                ) : (
                  <div className="font-mono-tech tabular-nums text-[26px] font-medium leading-none text-[#F2F4F8]">
                    {stat.value}
                  </div>
                )}
                <div className="font-mono-tech mt-2 text-[11px] text-[#626775]">
                  {stat.sub}
                </div>
              </div>
            ))}
          </div>

          <div className="px-12 py-6 max-sm:px-4">
            <div className="overflow-hidden rounded-[6px] border border-white/[0.08] bg-[#121419]/90">
              <Table>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead>Time (UTC)</TableHead>
                    <TableHead>Archive</TableHead>
                    <TableHead>Verdict</TableHead>
                    <TableHead className="text-right">Box Proof ID</TableHead>
                    <TableHead className="text-right">Checkpoint</TableHead>
                    <TableHead className="w-8" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {loading
                    ? Array.from({ length: 4 }).map((_, i) => (
                        <TableRow key={i} className="hover:bg-transparent">
                          <TableCell><Skeleton className="h-4 w-32" /></TableCell>
                          <TableCell><Skeleton className="h-4 w-44" /></TableCell>
                          <TableCell><Skeleton className="h-5 w-24" /></TableCell>
                          <TableCell className="text-right"><Skeleton className="ml-auto h-4 w-28" /></TableCell>
                          <TableCell className="text-right"><Skeleton className="ml-auto h-4 w-16" /></TableCell>
                          <TableCell />
                        </TableRow>
                      ))
                    : runs.slice(0, 5).map((r) => (
                        <TableRow
                          key={r.run_id}
                          onClick={() => onOpenRun(r.run_id)}
                          className="group cursor-pointer font-mono-tech text-[12px]"
                        >
                          <TableCell className="text-[#71717A] whitespace-nowrap">
                            {formatTime(r.checked_at_utc)}
                          </TableCell>
                          <TableCell className="text-[#F2F4F8] whitespace-nowrap">
                            {r.archive_name}
                          </TableCell>
                          <TableCell>
                            <Badge dotColor={verdictDot(r.verdict)}>{r.verdict}</Badge>
                          </TableCell>
                          <TableCell className="text-right text-[#A1A1AA]">
                            {r.box_proof_json_id || "—"}
                          </TableCell>
                          <TableCell className="text-right text-[#A1A1AA] whitespace-nowrap">
                            {r.drill_reset?.checkpoint_id
                              ? `${r.drill_reset.checkpoint_id} · ${r.drill_reset.restore_wait_ms ?? 0}ms`
                              : "—"}
                          </TableCell>
                          <TableCell className="pr-3 text-right">
                            <ChevronRight
                              className="ml-auto h-3.5 w-3.5 text-[#52525B] transition-all group-hover:translate-x-0.5 group-hover:text-[#F2F4F8]"
                              strokeWidth={1.5}
                            />
                          </TableCell>
                        </TableRow>
                      ))}
                </TableBody>
              </Table>
            </div>
          </div>
        </div>
      </section>

      <SpacerBand />

      {/* ==================== BAND 5: CENTERED ENDING CTA ==================== */}
      <section className="cta-grid-bg bg-[#0E0F12] px-12 py-24 text-center max-sm:px-4 max-sm:py-16">
        <div className="mb-6 inline-flex h-14 w-14 items-center justify-center rounded-[10px] border border-white/[0.12] bg-[#161820] text-[#F2F4F8] shadow-[0_14px_36px_rgba(0,0,0,0.45)]">
          <BackstopMark size={30} />
        </div>
        <h2 className="font-serif-display mb-3 text-[clamp(28px,3.2vw,38px)] font-normal tracking-[-0.015em] text-[#F2F4F8]">
          Start verifying your backups
        </h2>
        <p className="font-mono-tech mx-auto max-w-[520px] text-[13px] text-[#8F95A3]">
          Run a live restore drill in seconds or drop your own archive — no login required.
        </p>
        <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
          <Button size="lg" onClick={() => onNavigate("console", { mode: "builtin" })}>
            Open Console
          </Button>
          <Button
            variant="outline"
            size="lg"
            onClick={() => onNavigate("console", { mode: "upload" })}
          >
            <Upload className="h-4 w-4" strokeWidth={1.5} />
            Test an Archive
            <kbd className="font-mono-tech ml-0.5 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[4px] border border-white/15 bg-white/[0.04] px-1 text-[10px] text-[#8F95A3]">
              U
            </kbd>
          </Button>
        </div>
      </section>
    </div>
  );
}

function HeroDiffList({ run }: { run: RunRecord }) {
  const diff = run.structural_diff;
  const rows: Array<{ key: string; val: string; drop: boolean }> = [];

  for (const [tbl, td] of Object.entries(diff?.table_diffs ?? {})) {
    if (td.status === "DROP" || td.status === "MISSING") {
      rows.push({
        key: tbl.split(":").pop() || tbl,
        val: `${td.baseline} → ${td.current} (${Number(td.pct_change).toFixed(1)}%)`,
        drop: true,
      });
    }
  }
  for (const folder of diff?.missing_folders ?? []) {
    rows.push({ key: `${folder}/`, val: "MISSING", drop: true });
  }
  if (diff && diff.file_count_baseline !== null && diff.file_count_baseline !== undefined) {
    const pct = Number(diff.file_count_pct_change ?? 0);
    rows.push({
      key: "total_files",
      val: `${diff.file_count_baseline} → ${diff.file_count_current} (${pct.toFixed(1)}%)`,
      drop: pct <= -20,
    });
  }

  if (!rows.length) {
    return <div className="font-mono-tech text-[12px] text-[#8F95A3]">No regressions recorded.</div>;
  }

  return (
    <div className="flex flex-col gap-2 font-mono-tech text-[12px]">
      {rows.map((r) => (
        <div
          key={r.key}
          className="flex items-baseline justify-between gap-3 rounded-[4px] border border-[#27272A] bg-[#0B0C10] px-3 py-2"
        >
          <span className="truncate text-[#E4E4E7]">{r.key}</span>
          <span className={r.drop ? "shrink-0 text-[#F87171]" : "shrink-0 text-[#3ECF8E]"}>
            {r.val}
          </span>
        </div>
      ))}
    </div>
  );
}

function WalkthroughWindow({
  idx,
  loading,
  status,
  rotRun,
  museRun,
}: {
  idx: number;
  loading: boolean;
  status: StatusPayload | null;
  rotRun: RunRecord | null;
  museRun: RunRecord | null;
}) {
  if (loading) {
    return (
      <>
        <WindowDots title="loading live data…" />
        <div className="space-y-3 p-6">
          <Skeleton className="h-5 w-1/2" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-4 w-3/4" />
        </div>
      </>
    );
  }

  if (idx === 0) {
    const diffEntries = Object.entries(rotRun?.structural_diff?.table_diffs ?? {});
    return (
      <>
        <WindowDots
          title={`structural_diff · ${rotRun?.archive_name ?? "backup"}`}
          badge={rotRun ? <Badge dotColor={verdictDot(rotRun.verdict)}>{rotRun.verdict}</Badge> : null}
        />
        <div className="space-y-4 p-5">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>Artifact</TableHead>
                <TableHead className="text-right">Baseline</TableHead>
                <TableHead className="text-right">Restored</TableHead>
                <TableHead className="text-right">Delta</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="font-mono-tech text-[12px]">
              {diffEntries.map(([tbl, td]) => (
                <TableRow key={tbl} className="hover:bg-transparent">
                  <TableCell className="text-[#E4E4E7]">{tbl}</TableCell>
                  <TableCell className="text-right text-[#A1A1AA]">{td.baseline}</TableCell>
                  <TableCell className="text-right text-[#F2F4F8]">{td.current}</TableCell>
                  <TableCell
                    className={`text-right ${
                      td.status === "DROP" || td.status === "MISSING"
                        ? "text-[#F87171]"
                        : "text-[#3ECF8E]"
                    }`}
                  >
                    {td.delta >= 0 ? `+${td.delta}` : td.delta} ({Number(td.pct_change).toFixed(1)}%)
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <p className="font-mono-tech text-[11.5px] text-[#8F95A3]">
            Pinecone baseline: <code className="text-[#E4E4E7]">{shortId(rotRun?.pinecone_baseline_id)}</code>
            {" · "}
            Meta Muse check: <code className="text-[#E4E4E7]">{museRun?.agent_model || "muse-ember-1.1"}</code>
          </p>
        </div>
      </>
    );
  }

  if (idx === 1) {
    const names = status?.connectors?.map((c) => c.provider).join(", ") || "box, pinecone, meta";
    return (
      <>
        <WindowDots
          title="isolation_boundary.map"
          badge={<Badge dotColor="pass">ENFORCED</Badge>}
        />
        <div className="space-y-4 p-5">
          <div className="grid grid-cols-1 items-stretch gap-3 sm:grid-cols-[1fr_auto_1fr]">
            <div className="rounded-[6px] border border-[#27272A] bg-[#0B0C10] p-4 font-mono-tech text-[11.5px]">
              <div className="mb-2.5 font-semibold text-[#F2F4F8]">backstop-ctrl</div>
              <KV label="Role" val="web + policy" />
              <KV label="Connectors" val={names} />
              <KV label="Env keys" val={String(status?.ctrl_env_secrets ?? 0)} />
            </div>
            <div className="flex items-center justify-center font-mono-tech text-[10.5px] text-[#626775]">
              keyed RPC →
            </div>
            <div className="rounded-[6px] border border-white/25 bg-[#0B0C10] p-4 font-mono-tech text-[11.5px]">
              <div className="mb-2.5 font-semibold text-[#F2F4F8]">backstop-drill</div>
              <KV label="Egress" val={status?.drill?.egress_policy || "deny *"} />
              <KV label="Connectors" val="0" />
              <KV label="Env keys" val={String(status?.drill?.env_secret_count ?? 0)} />
            </div>
          </div>
          <p className="font-mono-tech text-[11.5px] text-[#8F95A3]">
            Archive unpacking and <InlineCode>python3 -I</InlineCode> checks run strictly inside <InlineCode>backstop-drill</InlineCode> under decoy credential canaries.
          </p>
        </div>
      </>
    );
  }

  if (idx === 2) {
    return (
      <>
        <WindowDots
          title="box_append_only.json"
          badge={<Badge dotColor="pass">IMMUTABLE</Badge>}
        />
        <div className="grid grid-cols-1 gap-3 p-5 sm:grid-cols-2">
          <Tile
            label="DELETE Probe"
            value={
              status?.box_append_only_http
                ? `HTTP ${status.box_append_only_http} (denied)`
                : "pending"
            }
          />
          <Tile
            label="Proofs Uploaded"
            value={`${status?.counts?.box_proofs_uploaded ?? "—"} files (.json + .md)`}
          />
          <Tile label="Source File ID" value={rotRun?.box_source_file_id || "—"} />
          <Tile label="Proof JSON ID" value={rotRun?.box_proof_json_id || "—"} />
        </div>
      </>
    );
  }

  const rst = rotRun?.drill_reset;
  const snippet = String(museRun?.agent_script || "# Verification script generated per archive")
    .split("\n")
    .slice(0, 6)
    .join("\n");
  return (
    <>
      <WindowDots
        title="checkpoint_reset.log"
        badge={<Badge dotColor="pass">{rst?.saw_reboot ? "REBOOTED" : "READY"}</Badge>}
      />
      <div className="space-y-4 p-5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Tile label="Checkpoint" value={rst?.checkpoint_id || status?.drill?.checkpoint_id || "—"} />
          <Tile label="Restore Wait" value={rst?.restore_wait_ms ? `${rst.restore_wait_ms} ms` : "—"} />
          <Tile label="Boot ID Before" value={rst?.boot_id_before || "—"} />
          <Tile label="Boot ID After" value={rst?.boot_id_after || "—"} />
        </div>
        <pre className="font-mono-tech overflow-x-auto rounded-[4px] border border-[#27272A] bg-[#0B0C10] p-3.5 text-[11px] leading-relaxed text-[#A1A1AA]">
          {snippet}
        </pre>
      </div>
    </>
  );
}

function SchemaWindow({ loading, run }: { loading: boolean; run: RunRecord | null }) {
  if (loading || !run) {
    return (
      <>
        <WindowDots title="snapshot · proof_certificate.json" />
        <div className="space-y-2.5 p-6">
          {Array.from({ length: 8 }).map((_, i) => (
            <Skeleton key={i} className={`h-4 ${i % 3 === 0 ? "w-3/4" : i % 2 === 0 ? "w-1/2" : "w-2/3"}`} />
          ))}
        </div>
      </>
    );
  }

  const snap = run.snapshot ?? {};
  const tables = Object.entries(snap.tables ?? {}).slice(0, 6);
  const rows: Array<{ key?: string; val: string; dim?: boolean; ok?: boolean }> = [
    { val: "{", dim: true },
    { key: "  archive_name", val: `"${run.archive_name}",` },
    { key: "  verdict", val: `"${run.verdict}",`, ok: run.verdict === "VERIFIED" },
    { key: "  file_count", val: `${snap.file_count ?? 0},` },
    { key: "  folders", val: `${JSON.stringify(snap.folders ?? [])},` },
    { key: "  sqlite_ok", val: `${snap.sqlite_ok !== false},`, ok: snap.sqlite_ok !== false },
    { key: "  tables", val: "{", dim: true },
    ...tables.map(([k, v], i) => ({
      key: `    ${k}`,
      val: `${v}${i < tables.length - 1 ? "," : ""}`,
    })),
    { val: "  },", dim: true },
    { key: "  sha256", val: `"${(run.archive_sha256 || "").slice(0, 24)}…",` },
    { key: "  box_proof_json_id", val: `"${run.box_proof_json_id || "local-proof"}"` },
    { val: "}", dim: true },
  ];

  return (
    <>
      <WindowDots
        title={`snapshot · ${run.backup_series || "archive"}.proof.json`}
        badge={<Badge dotColor="pass">{run.verdict}</Badge>}
      />
      <div className="overflow-x-auto p-5 font-mono-tech text-[12px] leading-[1.78]">
        {rows.map((line, i) => {
          const indent = line.key?.match(/^(\s*)/)?.[1] ?? "";
          const label = line.key?.trimStart() ?? "";
          return (
            <div key={i} className="flex gap-4 whitespace-pre">
              <span className="w-5 shrink-0 select-none text-right text-[#52525B]">
                {i + 1}
              </span>
              <span>
                {line.key && (
                  <>
                    <span>{indent}</span>
                    <span className="text-[#6C9EFF]">"{label}"</span>
                    <span className="text-[#626775]">: </span>
                  </>
                )}
                <span
                  className={
                    line.ok
                      ? "text-[#3ECF8E]"
                      : line.dim
                      ? "text-[#71717A]"
                      : "text-[#E4E4E7]"
                  }
                >
                  {line.val}
                </span>
              </span>
            </div>
          );
        })}
      </div>
    </>
  );
}

function KV({ label, val }: { label: string; val: string }) {
  return (
    <div className="flex justify-between gap-2 border-b border-white/[0.06] py-1 last:border-b-0">
      <span className="text-[#71717A]">{label}</span>
      <span className="text-right text-[#F2F4F8]">{val}</span>
    </div>
  );
}

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-[6px] border border-[#27272A] bg-[#0B0C10] p-3.5">
      <div className="font-mono-tech mb-1 text-[10px] uppercase tracking-[0.07em] text-[#71717A]">
        {label}
      </div>
      <div className="font-mono-tech break-all text-[12px] text-[#F2F4F8]">{value}</div>
    </div>
  );
}
