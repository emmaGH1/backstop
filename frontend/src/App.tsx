import { useCallback, useEffect, useRef, useState } from "react";
import { ConsolePage } from "@/components/ConsolePage";
import { Footer } from "@/components/Footer";
import { LandingPage } from "@/components/LandingPage";
import { Navbar } from "@/components/Navbar";
import { OwnerSyncModal } from "@/components/OwnerSyncModal";
import { fetchRuns, fetchStatus, streamBuiltinDrill, streamUploadDrill } from "@/lib/api";
import type { RunRecord, SessionBaseline, StatusPayload, StepEvent } from "@/types";

type Route = "landing" | "console";

const SCENARIO_FILENAMES: Record<string, string> = {
  silent_rot: "life-ledger-w2-silent-rot.tar.gz",
  healthy: "life-ledger-w1.tar.gz",
  corrupt: "notes-vault-corrupt.zip",
  zipslip: "plugin-backup-zipslip.tar.gz",
  canary: "life-ledger-w1.tar.gz (canary trap)",
};

function readInitialRoute(): Route {
  const p = window.location.pathname;
  return p === "/console" || p === "/desk" ? "console" : "landing";
}

export function App() {
  const [route, setRoute] = useState<Route>(readInitialRoute);
  const [consoleMode, setConsoleMode] = useState<"builtin" | "upload">("builtin");
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [loading, setLoading] = useState(true);

  const [selectedScenario, setSelectedScenario] = useState("silent_rot");
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [activeRun, setActiveRun] = useState<RunRecord | null>(null);
  const [activeRunIsLive, setActiveRunIsLive] = useState(false);

  const [running, setRunning] = useState(false);
  const [liveLabel, setLiveLabel] = useState<string | null>(null);
  const [liveStartedAt, setLiveStartedAt] = useState<number | null>(null);
  const [liveSteps, setLiveSteps] = useState<Record<string, StepEvent>>({});
  const [queueMessage, setQueueMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [pinnedBaseline, setPinnedBaseline] = useState<SessionBaseline | null>(null);
  const [useBaseline, setUseBaseline] = useState(true);
  const [ownerOpen, setOwnerOpen] = useState(false);

  const stopStreamRef = useRef<(() => void) | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);

  const cancelStreams = useCallback(() => {
    if (stopStreamRef.current) {
      stopStreamRef.current();
      stopStreamRef.current = null;
    }
    if (uploadAbortRef.current) {
      uploadAbortRef.current.abort();
      uploadAbortRef.current = null;
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await fetchStatus());
    } catch {
      /* ignore transient refresh failure */
    }
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [st, rs] = await Promise.all([fetchStatus(), fetchRuns()]);
      setStatus(st);
      setRuns(rs);
      const preferred = rs.find((r) => r.verdict === "SILENT_ROT") ?? rs[0] ?? null;
      if (preferred) {
        setSelectedRunId(preferred.run_id);
        setActiveRun(preferred);
        setActiveRunIsLive(false);
      }
    } catch (err) {
      setErrorMessage(
        `Failed to load Backstop status: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (window.location.pathname === "/desk") {
      window.history.replaceState(null, "", "/console");
    }
    void loadAll();
    const onPop = () => setRoute(readInitialRoute());
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      cancelStreams();
    };
  }, [loadAll, cancelStreams]);

  useEffect(() => {
    document.title =
      route === "console"
        ? "Console — Backstop"
        : "Backstop — Verify Every Backup Before You Need It";
  }, [route]);

  const handleCancelDrill = useCallback(() => {
    cancelStreams();
    setQueueMessage(null);
    setRunning(false);
    setLiveStartedAt(null);
  }, [cancelStreams]);

  const navigate = useCallback(
    (next: Route, opts?: { mode?: "builtin" | "upload"; scrollTo?: string }) => {
      setRoute(next);
      if (opts?.mode) setConsoleMode(opts.mode);
      const nextPath = next === "console" ? "/console" : "/";
      if (window.location.pathname !== nextPath) {
        window.history.pushState({ route: next }, "", nextPath);
      }
      if (opts?.scrollTo) {
        setTimeout(() => {
          const el = document.getElementById(opts.scrollTo!);
          if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
        }, 40);
      } else {
        window.scrollTo({ top: 0, behavior: "auto" });
      }
    },
    []
  );

  const runBuiltin = useCallback(
    (scenarioOverride?: string) => {
      const sc = scenarioOverride ?? selectedScenario;
      setSelectedScenario(sc);
      cancelStreams();
      setErrorMessage(null);
      setQueueMessage(null);
      setRunning(true);
      setActiveRunIsLive(true);
      setLiveLabel(SCENARIO_FILENAMES[sc] ?? sc);
      setLiveStartedAt(Date.now());
      setLiveSteps({});

      stopStreamRef.current = streamBuiltinDrill(sc, {
        onQueued: (msg) => setQueueMessage(msg),
        onStep: (evt) => {
          setQueueMessage(null);
          setLiveSteps((prev) => ({ ...prev, [evt.step]: evt }));
        },
        onResult: (run) => {
          setActiveRun(run);
          setActiveRunIsLive(true);
          void refreshStatus();
        },
        onDone: () => {
          setQueueMessage(null);
          setRunning(false);
          setLiveStartedAt(null);
          stopStreamRef.current = null;
        },
        onError: (msg) => {
          setQueueMessage(null);
          setErrorMessage(msg);
          setRunning(false);
          setLiveStartedAt(null);
          stopStreamRef.current = null;
        },
      });
    },
    [selectedScenario, cancelStreams, refreshStatus]
  );

  const runUpload = useCallback(
    async (fileOverride?: File) => {
      const target = fileOverride ?? pendingFile;
      if (!target) return;
      cancelStreams();
      setErrorMessage(null);
      setQueueMessage(null);
      setRunning(true);
      setActiveRunIsLive(true);
      setLiveLabel(target.name);
      setLiveStartedAt(Date.now());
      setLiveSteps({});

      const ac = new AbortController();
      uploadAbortRef.current = ac;

      try {
        await streamUploadDrill(
          target,
          pinnedBaseline && useBaseline ? pinnedBaseline : null,
          {
            onQueued: (msg) => setQueueMessage(msg),
            onStep: (evt) => {
              setQueueMessage(null);
              setLiveSteps((prev) => ({ ...prev, [evt.step]: evt }));
            },
            onResult: (run) => {
              setActiveRun(run);
              setActiveRunIsLive(true);
              void refreshStatus();
            },
            onDone: () => {
              setQueueMessage(null);
              setRunning(false);
              setLiveStartedAt(null);
            },
            onError: (msg) => {
              setQueueMessage(null);
              setErrorMessage(msg);
              setRunning(false);
              setLiveStartedAt(null);
            },
          },
          ac.signal
        );
      } catch (err) {
        if (!(err instanceof Error && err.name === "AbortError")) {
          setErrorMessage(err instanceof Error ? err.message : "Upload failed.");
        }
        setQueueMessage(null);
        setRunning(false);
        setLiveStartedAt(null);
      } finally {
        uploadAbortRef.current = null;
        setLiveStartedAt(null);
      }
    },
    [pendingFile, pinnedBaseline, useBaseline, cancelStreams, refreshStatus]
  );

  const handleQuickDrill = useCallback(
    (scenario: string) => {
      navigate("console", { mode: "builtin" });
      setTimeout(() => runBuiltin(scenario), 20);
    },
    [navigate, runBuiltin]
  );

  const handleOpenRun = useCallback(
    (runId: string) => {
      const match = runs.find((r) => r.run_id === runId);
      if (match) {
        setSelectedRunId(match.run_id);
        setActiveRun(match);
        setActiveRunIsLive(false);
      }
      navigate("console", { mode: "builtin" });
    },
    [runs, navigate]
  );

  const handleDropFromLanding = useCallback(
    (file: File) => {
      setPendingFile(file);
      navigate("console", { mode: "upload" });
      setTimeout(() => {
        void runUpload(file);
      }, 40);
    },
    [navigate, runUpload]
  );

  const handleSelectRunInLedger = useCallback((run: RunRecord) => {
    setSelectedRunId(run.run_id);
    setActiveRun(run);
    setActiveRunIsLive(false);
    const el = document.getElementById("console-inspector");
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } else {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }, []);

  const handlePinBaseline = useCallback((run: RunRecord) => {
    const snap = run.snapshot ?? {};
    setPinnedBaseline({
      archive_name: run.archive_name,
      backup_series: run.backup_series,
      file_count: snap.file_count ?? 0,
      folders: snap.folders ?? [],
      tables: snap.tables ?? {},
      total_rows: snap.total_rows ?? 0,
    });
    setUseBaseline(true);
    setConsoleMode("upload");
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (ownerOpen) return;
      const tag = (e.target as HTMLElement | null)?.tagName ?? "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape" && running) {
        handleCancelDrill();
        return;
      }
      const k = e.key.toLowerCase();
      if (k === "h") navigate("landing");
      else if (k === "c" || k === "d") navigate("console", { mode: "builtin" });
      else if (k === "u") navigate("console", { mode: "upload" });
      else if (k === "o") setOwnerOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate, ownerOpen, running, handleCancelDrill]);

  return (
    <div className="relative flex min-h-screen flex-col">
      <div className="gutter-rail gutter-left" aria-hidden="true" />
      <div className="gutter-rail gutter-right" aria-hidden="true" />

      <Navbar
        route={route}
        consoleMode={consoleMode}
        onNavigate={navigate}
        onOpenOwnerSync={() => setOwnerOpen(true)}
      />

      <main className="relative z-10 mx-auto w-full max-w-[1180px] flex-1 border-x border-white/[0.08]">
        {route === "landing" ? (
          <LandingPage
            status={status}
            runs={runs}
            loading={loading}
            onNavigate={navigate}
            onQuickDrill={handleQuickDrill}
            onOpenRun={handleOpenRun}
            onDropArchive={handleDropFromLanding}
          />
        ) : (
          <ConsolePage
            status={status}
            runs={runs}
            loading={loading}
            mode={consoleMode}
            onModeChange={setConsoleMode}
            selectedScenario={selectedScenario}
            onScenarioChange={setSelectedScenario}
            activeRun={activeRun}
            activeRunIsLive={activeRunIsLive}
            selectedRunId={selectedRunId}
            onSelectRun={handleSelectRunInLedger}
            liveSteps={liveSteps}
            liveLabel={liveLabel}
            liveStartedAt={liveStartedAt}
            running={running}
            queueMessage={queueMessage}
            errorMessage={errorMessage}
            onRunBuiltin={runBuiltin}
            onCancelDrill={handleCancelDrill}
            pendingFile={pendingFile}
            onSelectFile={setPendingFile}
            onRunUpload={() => void runUpload()}
            pinnedBaseline={pinnedBaseline}
            useBaseline={useBaseline}
            onToggleUseBaseline={setUseBaseline}
            onPinBaseline={handlePinBaseline}
            onClearBaseline={() => setPinnedBaseline(null)}
          />
        )}
      </main>

      <Footer
        status={status}
        onNavigate={navigate}
        onQuickDrill={handleQuickDrill}
        onOpenOwnerSync={() => setOwnerOpen(true)}
      />

      <OwnerSyncModal
        open={ownerOpen}
        onOpenChange={setOwnerOpen}
        onSynced={() => void loadAll()}
      />
    </div>
  );
}
