import { useState } from "react";
import { ArrowUpRight, Menu } from "lucide-react";
import { BackstopMark } from "@/components/BackstopMark";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";

interface NavbarProps {
  route: "landing" | "console";
  consoleMode: "builtin" | "upload";
  onNavigate: (route: "landing" | "console", opts?: { mode?: "builtin" | "upload"; scrollTo?: string }) => void;
  onOpenOwnerSync: () => void;
}

export function Navbar({ route, consoleMode, onNavigate, onOpenOwnerSync }: NavbarProps) {
  const [menuOpen, setMenuOpen] = useState(false);

  const linkBase =
    "font-ui inline-flex items-center gap-1 border-b py-1 text-[13px] transition-colors whitespace-nowrap cursor-pointer";

  return (
    <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#0E0F12]/90 backdrop-blur-md">
      <div className="mx-auto flex h-[60px] w-full max-w-[1180px] items-center justify-between gap-4 border-x border-white/[0.08] px-4 sm:px-6 lg:px-12">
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

        <nav className="flex items-center gap-2.5 sm:gap-4 lg:gap-6" aria-label="Primary navigation">
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              onNavigate("landing");
            }}
            className={`${linkBase} max-sm:hidden ${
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
            className={`${linkBase} max-sm:hidden ${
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

          {route === "landing" ? (
            <Button size="sm" onClick={() => onNavigate("console", { mode: "builtin" })}>
              Open Console
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                onNavigate("console", {
                  mode: consoleMode === "builtin" ? "upload" : "builtin",
                })
              }
            >
              {consoleMode === "builtin" ? "Upload Archive" : "Built-in Drills"}
            </Button>
          )}

          <div className="md:hidden">
            <Popover open={menuOpen} onOpenChange={setMenuOpen}>
              <PopoverTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="Open navigation menu">
                  <Menu className="h-4 w-4" strokeWidth={1.5} />
                </Button>
              </PopoverTrigger>
              <PopoverContent side="bottom" align="end" className="w-52 p-2">
                <div className="flex flex-col gap-0.5 font-ui text-[13px]">
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false);
                      onNavigate("landing");
                    }}
                    className={`sm:hidden rounded-[4px] px-3 py-2 text-left hover:bg-white/[0.06] hover:text-[#F2F4F8] cursor-pointer ${
                      route === "landing" ? "bg-white/[0.06] text-[#F2F4F8]" : "text-[#D4D4D8]"
                    }`}
                  >
                    Overview
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false);
                      onNavigate("console", { mode: "builtin" });
                    }}
                    className={`sm:hidden rounded-[4px] px-3 py-2 text-left hover:bg-white/[0.06] hover:text-[#F2F4F8] cursor-pointer ${
                      route === "console" ? "bg-white/[0.06] text-[#F2F4F8]" : "text-[#D4D4D8]"
                    }`}
                  >
                    Console
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false);
                      onNavigate("landing", { scrollTo: "how-it-works" });
                    }}
                    className="rounded-[4px] px-3 py-2 text-left text-[#D4D4D8] hover:bg-white/[0.06] hover:text-[#F2F4F8] cursor-pointer"
                  >
                    How it works
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false);
                      onOpenOwnerSync();
                    }}
                    className="rounded-[4px] px-3 py-2 text-left text-[#D4D4D8] hover:bg-white/[0.06] hover:text-[#F2F4F8] cursor-pointer"
                  >
                    Owner Sync
                  </button>
                  <a
                    href="https://github.com/emmaGH1/backstop"
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={() => setMenuOpen(false)}
                    className="inline-flex items-center justify-between rounded-[4px] px-3 py-2 text-[#D4D4D8] hover:bg-white/[0.06] hover:text-[#F2F4F8]"
                  >
                    <span>GitHub</span>
                    <ArrowUpRight className="h-3.5 w-3.5 opacity-60" strokeWidth={1.5} />
                  </a>
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </nav>
      </div>
    </header>
  );
}
