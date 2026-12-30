import { ArrowUpRight } from "lucide-react";
import { BackstopMark } from "@/components/BackstopMark";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";

interface NavbarProps {
  route: "landing" | "console";
  onNavigate: (route: "landing" | "console", opts?: { mode?: "builtin" | "upload"; scrollTo?: string }) => void;
  onOpenOwnerSync: () => void;
}

export function Navbar({ route, onNavigate, onOpenOwnerSync }: NavbarProps) {
  const linkBase =
    "font-ui inline-flex items-center gap-1 border-b py-1 text-[13px] transition-colors whitespace-nowrap cursor-pointer";

  return (
    <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#0E0F12]/90 backdrop-blur-md">
      <div className="mx-auto flex h-[60px] w-full max-w-[1180px] items-center justify-between gap-4 border-x border-white/[0.08] px-12 max-sm:px-4">
        <a
          href="/"
          onClick={(e) => {
            e.preventDefault();
            onNavigate("landing");
          }}
          className="inline-flex shrink-0 items-center gap-2.5 text-[#F2F4F8]"
        >
          <BackstopMark size={22} />
          <span className="font-ui text-[15px] font-semibold tracking-[-0.02em]">
            Backstop
          </span>
        </a>

        <nav className="flex items-center gap-6 max-sm:gap-3" aria-label="Primary navigation">
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              onNavigate("landing");
            }}
            className={`${linkBase} ${
              route === "landing"
                ? "border-[#F2F4F8] text-[#F2F4F8]"
                : "border-transparent text-[#8F95A3] hover:border-white/30 hover:text-[#F2F4F8]"
            }`}
          >
            Overview
          </a>
          <a
            href="/#how-it-works"
            onClick={(e) => {
              e.preventDefault();
              onNavigate("landing", { scrollTo: "how-it-works" });
            }}
            className={`${linkBase} border-transparent text-[#8F95A3] hover:border-white/30 hover:text-[#F2F4F8] max-md:hidden`}
          >
            How it works
          </a>
          <a
            href="/console"
            onClick={(e) => {
              e.preventDefault();
              onNavigate("console", { mode: "builtin" });
            }}
            className={`${linkBase} ${
              route === "console"
                ? "border-[#F2F4F8] text-[#F2F4F8]"
                : "border-transparent text-[#8F95A3] hover:border-white/30 hover:text-[#F2F4F8]"
            }`}
          >
            Console
          </a>
          <a
            href="https://github.com/emmaGH1/backstop"
            target="_blank"
            rel="noopener noreferrer"
            className={`${linkBase} border-transparent text-[#8F95A3] hover:border-white/30 hover:text-[#F2F4F8] max-md:hidden`}
          >
            GitHub
            <ArrowUpRight className="h-3.5 w-3.5 opacity-60" strokeWidth={1.5} />
          </a>

          <Separator orientation="vertical" className="h-4 max-md:hidden" />

          <button
            type="button"
            onClick={onOpenOwnerSync}
            className="font-ui whitespace-nowrap border-b border-transparent py-1 text-[13px] text-[#8F95A3] transition-colors hover:border-white/30 hover:text-[#F2F4F8] max-md:hidden cursor-pointer"
          >
            Owner Sync
          </button>

          <Button size="sm" onClick={() => onNavigate("console", { mode: "builtin" })}>
            Open Console
          </Button>
        </nav>
      </div>
    </header>
  );
}
