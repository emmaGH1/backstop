import { ArrowUpRight } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { StatusPayload } from "@/types";

interface FooterProps {
  status: StatusPayload | null;
  onNavigate: (route: "landing" | "console", opts?: { mode?: "builtin" | "upload"; scrollTo?: string }) => void;
  onQuickDrill: (scenario: string) => void;
  onOpenOwnerSync: () => void;
}

export function Footer({ status, onNavigate, onQuickDrill, onOpenOwnerSync }: FooterProps) {
  const d = status?.drill;
  const isOk = status ? status.ctrl_env_secrets === 0 && Boolean(d?.ok) : null;
  const connectors = status?.connectors?.map((c) => c.provider).join(" · ") || "—";

  return (
    <footer className="relative z-10 mx-auto w-full max-w-[1180px] overflow-hidden border-x border-t border-white/[0.08] bg-[#0E0F12]">
      <div className="grid grid-cols-1 md:grid-cols-[1.45fr_1fr_1fr_1fr]">
        <div className="border-b border-white/[0.08] px-12 py-12 max-sm:px-4 md:border-b-0 md:border-r">
          <div className="font-serif-display mb-2.5 text-[16px] text-[#F2F4F8]">
            Backstop © 2026
          </div>
          <div className="mb-3.5 flex items-center gap-2 font-mono-tech text-[12px] text-[#8F95A3]">
            <a
              href="https://github.com/emmaGH1/backstop/blob/main/LICENSE"
              target="_blank"
              rel="noopener noreferrer"
              className="hover:text-[#F2F4F8] hover:underline"
            >
              MIT License
            </a>
            <span className="text-[#8F95A3]">·</span>
            <a
              href="https://github.com/emmaGH1/backstop"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 hover:text-[#F2F4F8] hover:underline"
            >
              GitHub
              <ArrowUpRight className="h-3 w-3 opacity-60" strokeWidth={1.5} />
            </a>
          </div>
          <p className="mb-6 max-w-[280px] font-mono-tech text-[11.5px] leading-relaxed text-[#8F95A3]">
            Zero provider keys on either Sprite. Pure Python stdlib across two isolated microVMs.
          </p>

          <Popover>
            <PopoverTrigger asChild>
              <button
                type="button"
                className="font-mono-tech inline-flex items-center gap-2 rounded-[4px] border border-white/[0.15] bg-[#121419] px-2.5 py-1.5 text-[11px] text-[#8F95A3] transition-colors hover:border-white/25 hover:text-[#F2F4F8] cursor-pointer"
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    isOk === null
                      ? "bg-[#D4A75A]"
                      : isOk
                      ? "bg-[#3ECF8E]"
                      : "bg-[#F87171]"
                  }`}
                />
                <span>
                  {!status
                    ? "checking live Sprites…"
                    : d?.ok
                    ? `2 Sprites · ${d.egress_policy || "—"} · ${d.env_secret_count ?? 0} keys`
                    : "drill: unreachable"}
                </span>
              </button>
            </PopoverTrigger>
            <PopoverContent side="top" align="start">
              <div className="mb-2 font-ui text-[12px] font-semibold text-[#F2F4F8]">
                Live Sprite Telemetry
              </div>
              <div className="space-y-1.5 font-mono-tech text-[11px]">
                <Row label="ctrl env keys" value={String(status?.ctrl_env_secrets ?? "—")} />
                <Row label="ctrl connectors" value={connectors} />
                <Row label="drill egress" value={d?.egress_policy || "—"} />
                <Row label="drill env keys" value={d?.ok ? String(d.env_secret_count ?? 0) : "—"} />
                <Row
                  label="boot / checkpoint"
                  value={d?.ok ? `${d.boot_id || "?"} / ${d.checkpoint_id || "—"}` : "unreachable"}
                />
                <Row
                  label="Box DELETE probe"
                  value={
                    status?.box_append_only_http
                      ? `HTTP ${status.box_append_only_http} (${status.box_append_only_enforced ? "denied" : "allowed"})`
                      : "unprobed"
                  }
                />
              </div>
            </PopoverContent>
          </Popover>
        </div>

        <div className="border-b border-white/[0.08] px-8 py-12 max-sm:px-4 md:border-b-0 md:border-r">
          <div className="font-serif-display mb-4 text-[15px] text-[#F2F4F8]">Product</div>
          <ul className="space-y-2.5 font-mono-tech text-[12px] text-[#8F95A3]">
            <li>
              <button type="button" onClick={() => onNavigate("landing")} className="hover:text-[#F2F4F8] hover:underline cursor-pointer">
                Overview
              </button>
            </li>
            <li>
              <button
                type="button"
                onClick={() => onNavigate("landing", { scrollTo: "how-it-works" })}
                className="hover:text-[#F2F4F8] hover:underline cursor-pointer"
              >
                How it works
              </button>
            </li>
            <li>
              <button
                type="button"
                onClick={() => onNavigate("console", { mode: "builtin" })}
                className="hover:text-[#F2F4F8] hover:underline cursor-pointer"
              >
                Console
              </button>
            </li>
            <li>
              <button
                type="button"
                onClick={() => onNavigate("console", { mode: "upload" })}
                className="hover:text-[#F2F4F8] hover:underline cursor-pointer"
              >
                Upload Archive
              </button>
            </li>
            <li>
              <button type="button" onClick={onOpenOwnerSync} className="hover:text-[#F2F4F8] hover:underline cursor-pointer">
                Owner Sync
              </button>
            </li>
          </ul>
        </div>

        <div className="border-b border-white/[0.08] px-8 py-12 max-sm:px-4 md:border-b-0 md:border-r">
          <div className="font-serif-display mb-4 text-[15px] text-[#F2F4F8]">Live Drills</div>
          <ul className="space-y-2.5 font-mono-tech text-[12px] text-[#8F95A3]">
            {[
              ["silent_rot", "Silent Rot (w2)"],
              ["healthy", "Healthy Baseline (w1)"],
              ["corrupt", "Corrupt ZIP"],
              ["zipslip", "Zip-Slip Guard"],
              ["canary", "Canary Trap"],
            ].map(([key, label]) => (
              <li key={key}>
                <button
                  type="button"
                  onClick={() => onQuickDrill(key)}
                  className="hover:text-[#F2F4F8] hover:underline cursor-pointer"
                >
                  {label}
                </button>
              </li>
            ))}
          </ul>
        </div>

        <div className="px-8 py-12 max-sm:px-4 md:pl-8 md:pr-12">
          <div className="font-serif-display mb-4 text-[15px] text-[#F2F4F8]">Resources</div>
          <ul className="space-y-2.5 font-mono-tech text-[12px] text-[#8F95A3]">
            <li>
              <a href="/api/samples/life-ledger-w1.tar.gz" className="hover:text-[#F2F4F8] hover:underline">
                Sample w1 Healthy
              </a>
            </li>
            <li>
              <a href="/api/samples/life-ledger-w2-silent-rot.tar.gz" className="hover:text-[#F2F4F8] hover:underline">
                Sample w2 Silent Rot
              </a>
            </li>
            <li>
              <a href="/api/status" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:text-[#F2F4F8] hover:underline">
                API Status <ArrowUpRight className="h-3 w-3 opacity-60" strokeWidth={1.5} />
              </a>
            </li>
            <li>
              <a href="/api/runs" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:text-[#F2F4F8] hover:underline">
                API Runs <ArrowUpRight className="h-3 w-3 opacity-60" strokeWidth={1.5} />
              </a>
            </li>
            <li>
              <a
                href="https://github.com/emmaGH1/backstop/blob/main/LICENSE"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 hover:text-[#F2F4F8] hover:underline"
              >
                MIT License <ArrowUpRight className="h-3 w-3 opacity-60" strokeWidth={1.5} />
              </a>
            </li>
          </ul>
        </div>
      </div>

      <div
        aria-hidden="true"
        className="font-serif-display pointer-events-none select-none overflow-hidden border-t border-white/[0.08] px-6 pt-5 text-center text-[clamp(68px,13vw,168px)] leading-[0.84] tracking-[-0.04em] text-white/[0.035]"
      >
        Backstop
      </div>
    </footer>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-white/[0.06] py-1 last:border-b-0">
      <span className="text-[#8F95A3]">{label}</span>
      <span className="text-right text-[#F2F4F8]">{value}</span>
    </div>
  );
}
