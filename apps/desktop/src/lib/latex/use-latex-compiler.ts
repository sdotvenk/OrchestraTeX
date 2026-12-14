import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { platform } from "@tauri-apps/plugin-os";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  canShowLiveArtifact,
  isLiveEngineArtifact,
  LIVE_ENGINE_EDIT_DELAY_MS,
  LIVE_ENGINE_EVENT,
  type LiveEngineEvent,
  liveEngineArtifactPath,
  liveEngineEligible,
  projectRelativePath,
} from "./live-engine";
import {
  emptyTexpressoPreview,
  type TexpressoPage,
  type TexpressoQuery,
  type TexpressoStateEvent,
  type TexpressoStatus,
  updateTexpressoPreview,
} from "./texpresso-preview";
import type {
  CompilationResult,
  CompilationStatus,
  CompileOutputEvent,
  LaTeXCompilersStatus,
  LaTeXSettings,
  LatexBuildMode,
  LatexDiagnostic,
  LatexPreviewArtifact,
  SynctexResult,
  SynctexViewResult,
} from "./types";

export interface UseLatexCompilerOptions {
  settings: LaTeXSettings;
  projectPath: string | null;
  liveEnabled: boolean;
  onCompileStart?: (mainFile: string) => void;
}

type SourceBuffer = { path: string; text: string };

export interface CompileInvocationOptions {
  directory?: string;
  mainFile: string;
  editedAt?: number;
  savedSource?: SourceBuffer;
  removedSource?: string;
}

export const LIVE_DRAFT_DELAY_MS = 375;
const FULL_DELAY_MS = 2500;
let lastRequestId = 0;

function nextRequestId() {
  // Preserve invocation order even if Tauri dispatches cancellation before its build.
  lastRequestId = Math.max(
    lastRequestId + 1,
    Math.round((performance.timeOrigin + performance.now()) * 1000),
  );
  return lastRequestId;
}

export function useLatexCompiler({
  settings,
  projectPath,
  liveEnabled,
  onCompileStart,
}: UseLatexCompilerOptions) {
  const [compilersStatus, setCompilersStatus] = useState<LaTeXCompilersStatus | null>(null);
  const [isDetecting, setIsDetecting] = useState(false);

  const [compileStatus, setCompileStatus] = useState<CompilationStatus>("idle");
  const [compileLog, setCompileLog] = useState<CompileOutputEvent[]>([]);
  const [diagnostics, setDiagnostics] = useState<LatexDiagnostic[]>([]);
  const [lastResult, setLastResult] = useState<CompilationResult | null>(null);
  const [pdfPath, setPdfPath] = useState<string | null>(null);
  const [pdfVersion, setPdfVersion] = useState(0);
  const [previewArtifact, setPreviewArtifact] = useState<LatexPreviewArtifact | null>(null);
  const previewArtifactRef = useRef<LatexPreviewArtifact | null>(null);
  const [displayedArtifact, setDisplayedArtifact] = useState<LatexPreviewArtifact | null>(null);
  // Time from the last edit to the live engine's preview of it appearing on screen.
  const [liveLatencyMs, setLiveLatencyMs] = useState<number | null>(null);
  const displayedArtifactRef = useRef<LatexPreviewArtifact | null>(null);
  const [lastCompileDurationMs, setLastCompileDurationMs] = useState<number | null>(null);
  const [lastPdfBuildStartedAt, setLastPdfBuildStartedAt] = useState<number | null>(null);

  const settingsRef = useRef(settings);
  const onCompileStartRef = useRef(onCompileStart);
  onCompileStartRef.current = onCompileStart;
  const projectPathRef = useRef(projectPath);
  const liveEnabledRef = useRef(liveEnabled);
  liveEnabledRef.current = liveEnabled;
  const activeBuildRef = useRef<{ requestId: number; mode: LatexBuildMode } | null>(null);
  const revisionRef = useRef(0);
  const editedAtRef = useRef<number | null>(null);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoCompileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingLogRef = useRef<CompileOutputEvent[]>([]);
  const logRafRef = useRef<number | null>(null);
  const logSeqRef = useRef(0);
  const generationRef = useRef(0);

  const [texpressoStatus, setTexpressoStatus] = useState<TexpressoStatus | null>(null);
  const [texpressoPreview, setTexpressoPreview] = useState(emptyTexpressoPreview);
  const [texpressoListenersReady, setTexpressoListenersReady] = useState(false);
  const texpressoGenerationRef = useRef(0);
  const texpressoFrameRef = useRef<string | null>(null);
  const texpressoPageRef = useRef(0);
  const texpressoEditTimesRef = useRef(new Map<number, number>());
  const texpressoEnabledRef = useRef(false);
  const texpressoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const texpressoBuffersRef = useRef(new Map<string, string>());
  const [liveEngineAvailable, setLiveEngineAvailable] = useState<boolean | null>(null);
  const [liveEngineStatus, setLiveEngineStatus] = useState<"idle" | "preparing" | "running">(
    "idle",
  );
  const [liveEngineFailure, setLiveEngineFailure] = useState<string | null>(null);
  const liveEngineActiveRef = useRef(false);
  const liveEngineEditsRef = useRef(new Map<string, { text: string; revision: number }>());
  const liveEngineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liveEngineEditTimesRef = useRef(new Map<number, number>());
  settingsRef.current = settings;
  projectPathRef.current = projectPath;

  const flushCompileLog = useCallback(() => {
    if (logRafRef.current !== null) {
      cancelAnimationFrame(logRafRef.current);
      logRafRef.current = null;
    }
    if (pendingLogRef.current.length === 0) return;
    const batch = pendingLogRef.current;
    pendingLogRef.current = [];
    setCompileLog((prev) => {
      const next = [...prev, ...batch];
      return next.length > 1500 ? next.slice(next.length - 1500) : next;
    });
  }, []);

  // Listen to real-time compiler stdout/stderr lines (batched on Rust IPC & display refresh rate)
  useEffect(() => {
    let active = true;
    const enqueue = (items: CompileOutputEvent[]) => {
      if (!active || items.length === 0) return;
      for (const item of items) {
        if (item.request_id !== activeBuildRef.current?.requestId) continue;
        logSeqRef.current += 1;
        pendingLogRef.current.push({ ...item, seq: logSeqRef.current });
      }
      if (logRafRef.current === null) {
        logRafRef.current = requestAnimationFrame(() => {
          flushCompileLog();
        });
      }
    };
    const unlistenSingle = listen<CompileOutputEvent>("latex-compile-output", (event) => {
      enqueue([event.payload]);
    });
    const unlistenBatch = listen<CompileOutputEvent[]>("latex-compile-output-batch", (event) => {
      enqueue(Array.isArray(event.payload) ? event.payload : []);
    });

    return () => {
      active = false;
      if (logRafRef.current !== null) {
        cancelAnimationFrame(logRafRef.current);
        logRafRef.current = null;
      }
      pendingLogRef.current = [];
      void unlistenSingle.then((unlisten) => unlisten());
      void unlistenBatch.then((unlisten) => unlisten());
    };
  }, [flushCompileLog]);

  const clearTimers = useCallback(() => {
    if (draftTimerRef.current !== null) clearTimeout(draftTimerRef.current);
    if (autoCompileTimerRef.current !== null) clearTimeout(autoCompileTimerRef.current);
    draftTimerRef.current = null;
    autoCompileTimerRef.current = null;
  }, []);

  const cancelBuild = useCallback((requestId: number) => {
    return invoke<boolean>("latex_stop_compilation", { requestId }).catch((error) => {
      console.error("Failed to stop LaTeX compilation:", error);
      return false;
    });
  }, []);

  // Reset build and preview state when the project changes.
  useEffect(() => {
    void projectPath;
    revisionRef.current += 1;
    editedAtRef.current = null;
    displayedArtifactRef.current = null;
    setDisplayedArtifact(null);
    previewArtifactRef.current = null;
    setPreviewArtifact(null);
    if (logRafRef.current !== null) {
      cancelAnimationFrame(logRafRef.current);
      logRafRef.current = null;
    }
    pendingLogRef.current = [];
    setCompileStatus("idle");
    setCompileLog([]);
    setDiagnostics([]);
    setLastResult(null);
    setPdfPath(null);
    setLastCompileDurationMs(null);
    setLastPdfBuildStartedAt(null);
    return () => {
      clearTimers();
      generationRef.current += 1;
      const build = activeBuildRef.current;
      activeBuildRef.current = null;
      if (build) void cancelBuild(build.requestId);
    };
  }, [cancelBuild, clearTimers, projectPath]);

  useEffect(() => {
    if (liveEnabled) return;
    if (draftTimerRef.current !== null) clearTimeout(draftTimerRef.current);
    draftTimerRef.current = null;
    const build = activeBuildRef.current;
    if (build?.mode === "draft") {
      activeBuildRef.current = null;
      void cancelBuild(build.requestId);
    }
    if (previewArtifactRef.current?.mode === "draft") {
      previewArtifactRef.current = null;
      setPreviewArtifact(null);
    }
  }, [cancelBuild, liveEnabled]);

  useEffect(() => {
    let active = true;
    const subscriptions = Promise.all([
      listen<TexpressoPage>("latex-texpresso-page", ({ payload }) => {
        if (!active) return;
        if (payload.generation === texpressoGenerationRef.current)
          texpressoFrameRef.current = payload.frameId;
        setTexpressoPreview((current) =>
          updateTexpressoPreview(current, { type: "page", page: payload }),
        );
      }),
      listen<TexpressoStateEvent>("latex-texpresso-state", ({ payload }) => {
        if (!active) return;
        if (payload.generation === texpressoGenerationRef.current && payload.stale)
          texpressoFrameRef.current = null;
        setTexpressoPreview((current) =>
          updateTexpressoPreview(current, { type: "state", state: payload }),
        );
      }),
    ]);
    void subscriptions.then(() => {
      if (active) setTexpressoListenersReady(true);
    });
    return () => {
      active = false;
      void subscriptions.then((items) =>
        items.forEach((unlisten) => {
          unlisten();
        }),
      );
    };
  }, []);

  useEffect(() => {
    if (!settings.experimentalTexpresso || !liveEnabled) {
      setTexpressoStatus(null);
      return;
    }
    try {
      if (platform() !== "macos") return;
    } catch {
      return;
    }
    let active = true;
    void invoke<TexpressoStatus>("latex_detect_texpresso")
      .then((status) => {
        if (active) setTexpressoStatus(status);
      })
      .catch(() => {
        if (active)
          setTexpressoStatus({ available: false, version: null, reason: "Detection failed" });
      });
    return () => {
      active = false;
    };
  }, [settings.experimentalTexpresso, liveEnabled]);

  const clearTexpressoTimer = useCallback(() => {
    if (texpressoTimerRef.current !== null) clearTimeout(texpressoTimerRef.current);
    texpressoTimerRef.current = null;
  }, []);

  const updateTexpresso = useCallback(
    (enabled: boolean, source?: { rescan: boolean; restart: boolean }) => {
      const directory = projectPathRef.current;
      const mainFile = settingsRef.current.mainFile;
      const request =
        source && directory && mainFile
          ? {
              directory,
              mainFile,
              buffers: Object.fromEntries(texpressoBuffersRef.current),
              ...source,
              page: texpressoPageRef.current,
            }
          : null;
      const generation = nextRequestId();
      texpressoGenerationRef.current = generation;
      texpressoFrameRef.current = null;
      setTexpressoPreview((current) =>
        updateTexpressoPreview(current, { type: "request", generation }),
      );
      texpressoEditTimesRef.current.clear();
      if (enabled && source && editedAtRef.current !== null)
        texpressoEditTimesRef.current.set(generation, editedAtRef.current);
      void invoke("latex_texpresso_update", {
        generation,
        enabled,
        request,
      }).catch((error) => console.debug("[TeXpresso preview]", error));
      return generation;
    },
    [],
  );

  useEffect(() => {
    if (
      !settings.experimentalTexpresso ||
      !liveEnabled ||
      !projectPath ||
      !settings.mainFile ||
      !texpressoStatus?.available ||
      !texpressoListenersReady
    )
      return;
    try {
      if (platform() !== "macos") return;
    } catch {
      return;
    }
    texpressoEnabledRef.current = true;
    texpressoPageRef.current = 0;
    updateTexpresso(true, { rescan: false, restart: false });
    return () => {
      texpressoEnabledRef.current = false;
      clearTexpressoTimer();
      texpressoBuffersRef.current.clear();
      updateTexpresso(false);
    };
  }, [
    clearTexpressoTimer,
    liveEnabled,
    projectPath,
    settings.experimentalTexpresso,
    settings.mainFile,
    texpressoStatus?.available,
    texpressoListenersReady,
    updateTexpresso,
  ]);

  useEffect(() => {
    let active = true;
    void invoke<boolean>("latex_live_engine_available")
      .then((available) => {
        if (active) setLiveEngineAvailable(available);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // Tectonic alone still counts: it is XeTeX too, and the live engine is far faster.
  const noInstalledTex =
    compilersStatus !== null &&
    !compilersStatus.pdflatex.available &&
    !compilersStatus.xelatex.available &&
    !compilersStatus.lualatex.available &&
    !compilersStatus.latexmk.available;
  const liveEngineWanted =
    liveEnabled &&
    !!projectPath &&
    !!settings.mainFile &&
    liveEngineAvailable === true &&
    liveEngineFailure === null &&
    !settings.experimentalTexpresso &&
    liveEngineEligible(settings, noInstalledTex);

  // Why the built-in engine is not previewing a document it should handle.
  const liveEngineNotice =
    !liveEnabled ||
    !projectPath ||
    !settings.mainFile ||
    settings.experimentalTexpresso ||
    !liveEngineEligible(settings, noInstalledTex)
      ? null
      : liveEngineFailure !== null
        ? `Live engine stopped: ${liveEngineFailure}`
        : liveEngineAvailable === false
          ? "The live engine helper is not in this build. Rebuild with scripts/build-live-engine.mjs."
          : null;

  // Forget a failure when the project or main file changes, so the engine is tried again.
  useEffect(() => {
    void projectPath;
    void settings.mainFile;
    setLiveEngineFailure(null);
  }, [projectPath, settings.mainFile]);

  useEffect(() => {
    if (!liveEngineWanted || !projectPath || !settings.mainFile) return;
    const mainFile = settings.mainFile;
    let active = true;
    const unlisten = listen<LiveEngineEvent>(LIVE_ENGINE_EVENT, ({ payload }) => {
      if (!active) return;
      if (payload.kind === "preparing") setLiveEngineStatus("preparing");
      else if (payload.kind === "ready" || payload.kind === "pdf") setLiveEngineStatus("running");
      if (payload.kind === "stopped" && payload.reason) {
        console.info("[Live engine] Stopped", payload.reason);
        liveEngineActiveRef.current = false;
        setLiveEngineFailure(payload.reason);
        return;
      }
      if (payload.kind !== "pdf" || projectPathRef.current !== projectPath) return;
      const editedAt = liveEngineEditTimesRef.current.get(payload.revision) ?? null;
      for (const revision of liveEngineEditTimesRef.current.keys())
        if (revision <= payload.revision) liveEngineEditTimesRef.current.delete(revision);
      const artifact: LatexPreviewArtifact = {
        path: liveEngineArtifactPath(payload.seq),
        projectPath,
        mainFile,
        mode: "live",
        revision: payload.revision,
        editedAt,
        startedAt: Date.now(),
      };
      previewArtifactRef.current = artifact;
      setPreviewArtifact(artifact);
    });
    void unlisten.then(() => {
      if (!active) return;
      liveEngineActiveRef.current = true;
      // Edits made before the engine starts are sent after it starts.
      void invoke("latex_live_engine_start", { mainFile }).catch((error: unknown) => {
        if (!active) return;
        console.info("[Live engine] Not started", error);
        liveEngineActiveRef.current = false;
        setLiveEngineFailure(String(error));
      });
    });
    return () => {
      active = false;
      setLiveEngineStatus("idle");
      liveEngineActiveRef.current = false;
      if (liveEngineTimerRef.current !== null) clearTimeout(liveEngineTimerRef.current);
      liveEngineTimerRef.current = null;
      liveEngineEditsRef.current.clear();
      liveEngineEditTimesRef.current.clear();
      void unlisten.then((stop) => stop());
      void invoke("latex_live_engine_stop").catch(() => {});
    };
  }, [liveEngineWanted, projectPath, settings.mainFile]);

  const flushLiveEngineEdits = useCallback(() => {
    liveEngineTimerRef.current = null;
    const edits = [...liveEngineEditsRef.current];
    liveEngineEditsRef.current.clear();
    for (const [path, { text, revision }] of edits) {
      void invoke("latex_live_engine_edit", { path, text, revision }).catch((error: unknown) =>
        console.debug("[Live engine] Edit not sent", error),
      );
    }
  }, []);

  // Called before local autosave so a superseded draft stops as soon as typing resumes.
  const markSourceEdited = useCallback(
    (editedAt = performance.now(), source?: SourceBuffer) => {
      editedAtRef.current = editedAt;
      if (texpressoEnabledRef.current) {
        clearTexpressoTimer();
        updateTexpresso(true);
        if (source) {
          texpressoBuffersRef.current.set(source.path, source.text);
          texpressoTimerRef.current = setTimeout(() => {
            texpressoTimerRef.current = null;
            updateTexpresso(true, { rescan: false, restart: false });
          }, 150);
        }
      }
      revisionRef.current += 1;
      editedAtRef.current = editedAt;
      clearTimers();
      previewArtifactRef.current = null;
      setPreviewArtifact(null);
      const directory = projectPathRef.current;
      const relative = source && directory ? projectRelativePath(source.path, directory) : null;
      if (liveEngineActiveRef.current && source && relative !== null) {
        const revision = revisionRef.current;
        liveEngineEditsRef.current.set(relative, { text: source.text, revision });
        liveEngineEditTimesRef.current.set(revision, editedAt);
        if (liveEngineTimerRef.current === null)
          liveEngineTimerRef.current = setTimeout(flushLiveEngineEdits, LIVE_ENGINE_EDIT_DELAY_MS);
      }
      const build = activeBuildRef.current;
      if (build?.mode === "draft") {
        activeBuildRef.current = null;
        void cancelBuild(build.requestId);
      }
      return editedAt;
    },
    [cancelBuild, clearTexpressoTimer, clearTimers, flushLiveEngineEdits, updateTexpresso],
  );

  const detectCompilers = useCallback(async () => {
    setIsDetecting(true);
    try {
      const result = await invoke<LaTeXCompilersStatus>("latex_detect_compilers");
      setCompilersStatus(result);
      return result;
    } catch (error) {
      console.error("Failed to detect compilers:", error);
      return null;
    } finally {
      setIsDetecting(false);
    }
  }, []);

  useEffect(() => {
    void detectCompilers();
  }, [detectCompilers]);

  const runBuild = useCallback(
    async (
      { directory, mainFile, editedAt }: CompileInvocationOptions,
      mode: LatexBuildMode,
      manual = false,
    ): Promise<CompilationResult | null> => {
      const targetDir = directory ?? projectPathRef.current;
      if (!targetDir || !mainFile || targetDir !== projectPathRef.current) return null;
      if (mode === "draft" && (activeBuildRef.current || !liveEnabledRef.current)) return null;
      const generation = ++generationRef.current;
      const revision = revisionRef.current;
      const requestId = nextRequestId();
      const startedAt = Date.now();
      activeBuildRef.current = { requestId, mode };

      if (mode === "full") {
        clearTimers();
        if (logRafRef.current !== null) {
          cancelAnimationFrame(logRafRef.current);
          logRafRef.current = null;
        }
        pendingLogRef.current = [];
        setCompileStatus("compiling");
        setCompileLog([]);
        if (manual) onCompileStartRef.current?.(mainFile);
      }

      try {
        const result = await invoke<CompilationResult>("latex_compile", {
          directory: targetDir,
          mainFile,
          mode,
          requestId,
        });
        if (
          generationRef.current !== generation ||
          activeBuildRef.current?.requestId !== requestId
        ) {
          return null;
        }

        if (mode === "full") {
          flushCompileLog();
          setLastResult(result);
          if (result.cancelled) {
            setCompileStatus("idle");
            return result;
          }
          setDiagnostics([...result.errors, ...result.warnings]);
          setLastCompileDurationMs(result.duration_ms);
          setCompileStatus(result.success ? "success" : "error");
        }

        if (result.success && result.pdf_path) {
          if (mode === "full") {
            setPdfPath(result.pdf_path);
            setPdfVersion((version) => version + 1);
            setLastPdfBuildStartedAt(startedAt);
          }
          if (revisionRef.current === revision && (mode === "full" || liveEnabledRef.current)) {
            const artifact: LatexPreviewArtifact = {
              path: result.pdf_path,
              projectPath: targetDir,
              mainFile,
              mode,
              revision,
              // Manual compile measures an outstanding edit when one exists.
              editedAt: editedAt ?? editedAtRef.current,
              startedAt,
            };
            previewArtifactRef.current = artifact;
            setPreviewArtifact(artifact);
          }
        }
        return result;
      } catch (error) {
        if (
          generationRef.current !== generation ||
          activeBuildRef.current?.requestId !== requestId
        ) {
          return null;
        }
        const message = error instanceof Error ? error.message : String(error);
        if (mode === "draft") {
          console.debug("[LaTeX preview] Draft failed", message);
          return null;
        }
        const failed: CompilationResult = {
          success: false,
          cancelled: false,
          exit_code: null,
          pdf_path: null,
          error: message,
          duration_ms: 0,
          errors: [{ file: mainFile, line: 0, message, severity: "error" }],
          warnings: [],
        };
        setLastResult(failed);
        setDiagnostics(failed.errors);
        setCompileStatus("error");
        return failed;
      } finally {
        if (activeBuildRef.current?.requestId === requestId) activeBuildRef.current = null;
      }
    },
    [clearTimers, flushCompileLog],
  );

  const compile = useCallback(
    (options: CompileInvocationOptions) => runBuild(options, "full", true),
    [runBuild],
  );

  const scheduleAutoCompile = useCallback(
    (options: CompileInvocationOptions, delayOverrideMs?: number) => {
      const current = settingsRef.current;
      const live = liveEnabledRef.current;
      if (
        texpressoEnabledRef.current &&
        (options.directory ?? projectPathRef.current) === projectPathRef.current &&
        options.mainFile === current.mainFile
      ) {
        const { savedSource, removedSource } = options;
        if (savedSource && texpressoBuffersRef.current.get(savedSource.path) === savedSource.text)
          texpressoBuffersRef.current.delete(savedSource.path);
        if (removedSource) texpressoBuffersRef.current.delete(removedSource);
        clearTexpressoTimer();
        updateTexpresso(true, { rescan: true, restart: removedSource !== undefined });
      }
      if (
        liveEngineActiveRef.current &&
        !options.savedSource &&
        (options.directory ?? projectPathRef.current) === projectPathRef.current
      ) {
        // Changes made outside the editor reach the live engine from disk.
        void invoke("latex_live_engine_refresh", { revision: revisionRef.current }).catch(
          (error: unknown) => console.debug("[Live engine] Refresh failed", error),
        );
      }
      if ((!live && !current.autoCompile) || !options.mainFile) return;
      // The live engine keeps the preview current; full builds (bibliography,
      // links, SyncTeX, export) run when the user presses Compile.
      if (live && liveEngineActiveRef.current) {
        clearTimers();
        return;
      }
      if (options.editedAt === undefined && activeBuildRef.current?.mode === "full") return;
      clearTimers();
      const editedAt =
        options.editedAt === undefined
          ? undefined
          : Math.max(options.editedAt, editedAtRef.current ?? 0);
      const elapsed = editedAt === undefined ? 0 : performance.now() - editedAt;
      const invocation = { ...options, editedAt };
      const revision = revisionRef.current;
      if (live && !liveEngineActiveRef.current) {
        draftTimerRef.current = setTimeout(
          () => {
            draftTimerRef.current = null;
            if (revisionRef.current === revision) void runBuild(invocation, "draft");
          },
          Math.max(0, LIVE_DRAFT_DELAY_MS - elapsed),
        );
      }
      const fullDelay = live
        ? FULL_DELAY_MS - elapsed
        : (delayOverrideMs ?? current.autoCompileDelayMs);
      autoCompileTimerRef.current = setTimeout(
        () => {
          autoCompileTimerRef.current = null;
          if (
            revisionRef.current === revision &&
            (liveEnabledRef.current || settingsRef.current.autoCompile)
          ) {
            void runBuild(invocation, "full");
          }
        },
        Math.max(0, fullDelay),
      );
    },
    [clearTexpressoTimer, clearTimers, runBuild, updateTexpresso],
  );

  const stopCompilation = useCallback(async () => {
    clearTimers();
    generationRef.current += 1;
    const build = activeBuildRef.current;
    activeBuildRef.current = null;
    setCompileStatus("idle");
    return build ? cancelBuild(build.requestId) : false;
  }, [cancelBuild, clearTimers]);

  const canDisplayArtifact = useCallback((artifact: LatexPreviewArtifact) => {
    if (artifact.projectPath !== projectPathRef.current) return false;
    if (artifact.path === displayedArtifactRef.current?.path) return true;
    if (isLiveEngineArtifact(artifact))
      return (
        liveEnabledRef.current &&
        liveEngineActiveRef.current &&
        canShowLiveArtifact(artifact, {
          projectPath: projectPathRef.current,
          mainFile: settingsRef.current.mainFile,
          displayedRevision: displayedArtifactRef.current?.revision ?? 0,
        })
      );
    return (
      artifact.path === previewArtifactRef.current?.path &&
      (!settingsRef.current.mainFile || artifact.mainFile === settingsRef.current.mainFile) &&
      artifact.revision === revisionRef.current &&
      (artifact.mode === "full" || liveEnabledRef.current)
    );
  }, []);

  const acknowledgePreview = useCallback((artifact: LatexPreviewArtifact) => {
    if (displayedArtifactRef.current?.path === artifact.path) return;
    displayedArtifactRef.current = artifact;
    setDisplayedArtifact(artifact);
    const pin = (elapsedMs?: number) => {
      if (isLiveEngineArtifact(artifact)) return;
      void invoke("latex_set_preview_artifact", { pdfPath: artifact.path, elapsedMs }).catch(
        console.error,
      );
    };
    if (artifact.editedAt === null) {
      pin();
      return;
    }
    const editedAt = artifact.editedAt;
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (displayedArtifactRef.current?.path !== artifact.path) return;
        const elapsedMs = Math.round(performance.now() - editedAt);
        pin(elapsedMs);
        if (isLiveEngineArtifact(artifact)) setLiveLatencyMs(elapsedMs);
        console.info("[LaTeX preview] Edit to visible", {
          mode: artifact.mode,
          elapsedMs,
          mainFile: artifact.mainFile,
          revision: artifact.revision,
        });
      }),
    );
  }, []);

  const getDisplayedArtifact = useCallback(() => displayedArtifactRef.current, []);
  const canCommentOnArtifact = useCallback(
    (artifact: LatexPreviewArtifact) =>
      artifact.projectPath === projectPathRef.current &&
      // Full builds, and live previews once they show the latest edit.
      (artifact.mode === "full" || isLiveEngineArtifact(artifact)) &&
      artifact.mainFile === settingsRef.current.mainFile &&
      artifact.revision === revisionRef.current &&
      artifact.path === displayedArtifactRef.current?.path,
    [],
  );

  const cleanAuxFiles = useCallback(async (directory?: string) => {
    const targetDir = directory ?? projectPathRef.current;
    if (!targetDir) return [];
    return invoke<string[]>("latex_clean_aux_files", {
      directory: targetDir,
      mainFile: settingsRef.current.mainFile ?? undefined,
    });
  }, []);

  const forwardSync = useCallback(
    async (params: {
      pdfPath: string;
      texPath: string;
      line: number;
      column?: number;
    }): Promise<SynctexViewResult> => {
      const line = Math.max(1, params.line);
      const column = Math.max(1, params.column ?? 1);
      // Live previews answer from the SyncTeX data the engine streams.
      if (isLiveEngineArtifact({ path: params.pdfPath }))
        return invoke<SynctexViewResult>("latex_live_engine_synctex_view", {
          texPath: params.texPath,
          line,
          column,
        });
      return invoke<SynctexViewResult>("latex_synctex_view", {
        pdfPath: params.pdfPath,
        texPath: params.texPath,
        line: Math.max(1, params.line),
        column: Math.max(1, params.column ?? 1),
      });
    },
    [],
  );

  const inverseSync = useCallback(
    async (params: {
      pdfPath: string;
      page: number;
      x: number;
      y: number;
    }): Promise<SynctexResult> => {
      return invoke<SynctexResult>("latex_synctex_edit", {
        pdfPath: params.pdfPath,
        page: params.page,
        x: params.x,
        y: params.y,
      });
    },
    [],
  );

  const setTexpressoPage = useCallback(
    (page: number) => {
      texpressoPageRef.current = Math.max(0, page);
      if (texpressoEnabledRef.current)
        return updateTexpresso(true, { rescan: false, restart: false });
    },
    [updateTexpresso],
  );

  const searchTexpresso = useCallback(async <T>(page: TexpressoPage, query: TexpressoQuery) => {
    const directory = projectPathRef.current;
    const mainFile = settingsRef.current.mainFile;
    const isCurrent = () =>
      texpressoEnabledRef.current &&
      liveEnabledRef.current &&
      settingsRef.current.experimentalTexpresso &&
      projectPathRef.current === directory &&
      settingsRef.current.mainFile === mainFile &&
      texpressoFrameRef.current === page.frameId;
    if (!isCurrent()) return null;
    try {
      const result = await invoke<T>("latex_texpresso_synctex", {
        generation: page.generation,
        frameId: page.frameId,
        query,
      });
      return isCurrent() ? result : null;
    } catch (error) {
      if (isCurrent()) throw error;
      return null;
    }
  }, []);

  const onTexpressoPaint = useCallback((generation: number) => {
    const editedAt = texpressoEditTimesRef.current.get(generation);
    if (process.env.NODE_ENV !== "production" && editedAt !== undefined) {
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (texpressoEditTimesRef.current.has(generation))
            console.info("[TeXpresso preview] Edit to image paint", {
              generation,
              elapsedMs: Math.round(performance.now() - editedAt),
            });
          texpressoEditTimesRef.current.delete(generation);
        }),
      );
    }
  }, []);

  const clearCompileLog = useCallback(() => {
    setCompileLog([]);
  }, []);

  return {
    liveEngineActive: liveEngineWanted,
    liveEngineFailure,
    liveEngineStatus: liveEngineWanted ? liveEngineStatus : "idle",
    liveEngineNotice,
    compilersStatus,
    texpressoStatus,
    texpressoPreview,
    setTexpressoPage,
    searchTexpresso,
    onTexpressoPaint,
    isDetecting,
    detectCompilers,
    compileStatus,
    isCompiling: compileStatus === "compiling",
    compileLog,
    diagnostics,
    lastResult,
    pdfPath,
    pdfVersion,
    previewArtifact,
    displayedArtifact,
    liveLatencyMs,
    canDisplayArtifact,
    acknowledgePreview,
    getDisplayedArtifact,
    canCommentOnArtifact,
    markSourceEdited,
    lastCompileDurationMs,
    lastPdfBuildStartedAt,
    compile,
    scheduleAutoCompile,
    stopCompilation,
    cleanAuxFiles,
    forwardSync,
    inverseSync,
    clearCompileLog,
  };
}
