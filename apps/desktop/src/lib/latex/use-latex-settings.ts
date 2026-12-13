import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_LATEX_SETTINGS,
  type LaTeXBuildProfile,
  type LaTeXCompiler,
  type LaTeXSettings,
  type LatexmkEngine,
  type MainFileDetectionResult,
} from "./types";

const STORAGE_KEY = "latex-settings";

function isValidCompiler(val: unknown): val is LaTeXCompiler {
  return (
    val === "auto" ||
    val === "latexmk" ||
    val === "pdflatex" ||
    val === "xelatex" ||
    val === "lualatex" ||
    val === "tectonic"
  );
}

function isValidEngine(val: unknown): val is LatexmkEngine {
  return val === "pdflatex" || val === "xelatex" || val === "lualatex";
}

function parseSavedLatexSettings(raw: string): LaTeXSettings {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  return {
    mainFile: typeof parsed.mainFile === "string" ? parsed.mainFile : null,
    compiler: isValidCompiler(parsed.compiler) ? parsed.compiler : DEFAULT_LATEX_SETTINGS.compiler,
    latexmkEngine: isValidEngine(parsed.latexmkEngine)
      ? parsed.latexmkEngine
      : DEFAULT_LATEX_SETTINGS.latexmkEngine,
    autoCompile:
      typeof parsed.autoCompile === "boolean"
        ? parsed.autoCompile
        : DEFAULT_LATEX_SETTINGS.autoCompile,
    autoCompileDelayMs:
      typeof parsed.autoCompileDelayMs === "number" &&
      Number.isFinite(parsed.autoCompileDelayMs) &&
      parsed.autoCompileDelayMs >= 200
        ? parsed.autoCompileDelayMs
        : DEFAULT_LATEX_SETTINGS.autoCompileDelayMs,
    shellEscape:
      typeof parsed.shellEscape === "boolean"
        ? parsed.shellEscape
        : DEFAULT_LATEX_SETTINGS.shellEscape,
    customArgs: Array.isArray(parsed.customArgs)
      ? parsed.customArgs.filter((a): a is string => typeof a === "string")
      : DEFAULT_LATEX_SETTINGS.customArgs,
    customCompilerPath:
      typeof parsed.customCompilerPath === "string" ? parsed.customCompilerPath : null,
    livePreviewByMode:
      typeof parsed.livePreviewByMode === "object" && parsed.livePreviewByMode !== null
        ? {
            chat:
              "chat" in parsed.livePreviewByMode &&
              typeof parsed.livePreviewByMode.chat === "boolean"
                ? parsed.livePreviewByMode.chat
                : undefined,
            ide:
              "ide" in parsed.livePreviewByMode && typeof parsed.livePreviewByMode.ide === "boolean"
                ? parsed.livePreviewByMode.ide
                : undefined,
          }
        : undefined,
    experimentalTexpresso: parsed.experimentalTexpresso === true,
    liveEngine: parsed.liveEngine !== false,
    cleanAuxOnClose:
      typeof parsed.cleanAuxOnClose === "boolean"
        ? parsed.cleanAuxOnClose
        : DEFAULT_LATEX_SETTINGS.cleanAuxOnClose,
  };
}

export function useLatexSettings() {
  const [initialSettings] = useState<LaTeXSettings>(() => {
    if (typeof window === "undefined") {
      return DEFAULT_LATEX_SETTINGS;
    }
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        return parseSavedLatexSettings(saved);
      }
    } catch {
      // Ignore parse errors
    }
    return DEFAULT_LATEX_SETTINGS;
  });

  const [settings, setSettings] = useState<LaTeXSettings>({
    ...initialSettings,
    compiler: DEFAULT_LATEX_SETTINGS.compiler,
    latexmkEngine: DEFAULT_LATEX_SETTINGS.latexmkEngine,
    shellEscape: false,
    customArgs: DEFAULT_LATEX_SETTINGS.customArgs,
    customCompilerPath: null,
  });
  const profileWrites = useRef(Promise.resolve(true));
  const [legacyBuildSettings, setLegacyBuildSettings] = useState<LaTeXBuildProfile | null>(
    initialSettings.shellEscape ||
      initialSettings.customCompilerPath ||
      initialSettings.customArgs.length
      ? initialSettings
      : null,
  );

  useEffect(() => {
    let active = true;
    const load = async () => {
      let profile = await invoke<LaTeXBuildProfile | null>("latex_get_build_profile");
      if (!profile) {
        // Carry forward the previously selected built-in compiler. Restore executable
        // paths, flags and shell escape only through the native settings confirmation.
        if (initialSettings.compiler !== "auto" || initialSettings.latexmkEngine !== "pdflatex") {
          profile = await invoke<LaTeXBuildProfile>("latex_save_build_profile", {
            profile: {
              compiler: initialSettings.compiler,
              latexmkEngine: initialSettings.latexmkEngine,
            },
          });
        }
      }
      if (active && profile) setSettings((previous) => ({ ...previous, ...profile }));
      return true;
    };
    profileWrites.current = load().catch((error) => {
      console.error("Failed to load LaTeX build settings:", error);
      return false;
    });
    return () => {
      active = false;
    };
  }, [initialSettings]);

  const [detectionResult, setDetectionResult] = useState<MainFileDetectionResult | null>(null);
  const [isDetecting, setIsDetecting] = useState(false);

  // Persist settings to localStorage
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const {
        mainFile,
        autoCompile,
        autoCompileDelayMs,
        cleanAuxOnClose,
        livePreviewByMode,
        experimentalTexpresso,
        liveEngine,
      } = settings;
      const saved = {
        mainFile,
        autoCompile,
        autoCompileDelayMs,
        cleanAuxOnClose,
        livePreviewByMode,
        experimentalTexpresso,
        liveEngine,
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...legacyBuildSettings, ...saved }));
    } catch {
      // Ignore storage errors
    }
  }, [legacyBuildSettings, settings]);

  const updateSettings = useCallback((updates: Partial<LaTeXSettings>) => {
    const { compiler, latexmkEngine, shellEscape, customArgs, customCompilerPath, ...local } =
      updates;
    if (Object.keys(local).length) setSettings((previous) => ({ ...previous, ...local }));
    if (
      compiler === undefined &&
      latexmkEngine === undefined &&
      shellEscape === undefined &&
      customArgs === undefined &&
      customCompilerPath === undefined
    ) {
      return Promise.resolve(true);
    }
    const save = async () => {
      const current = await invoke<LaTeXBuildProfile | null>("latex_get_build_profile");
      const requested: LaTeXBuildProfile = {
        compiler: compiler ?? current?.compiler ?? DEFAULT_LATEX_SETTINGS.compiler,
        latexmkEngine:
          latexmkEngine ?? current?.latexmkEngine ?? DEFAULT_LATEX_SETTINGS.latexmkEngine,
        shellEscape: shellEscape ?? current?.shellEscape ?? false,
        customArgs: customArgs ?? current?.customArgs ?? [],
        customCompilerPath:
          customCompilerPath === undefined
            ? (current?.customCompilerPath ?? null)
            : customCompilerPath,
      };
      const saved = await invoke<LaTeXBuildProfile>("latex_save_build_profile", {
        profile: requested,
      });
      setSettings((previous) => ({ ...previous, ...saved }));
      const accepted =
        saved.compiler === requested.compiler &&
        saved.latexmkEngine === requested.latexmkEngine &&
        saved.shellEscape === requested.shellEscape &&
        saved.customCompilerPath === requested.customCompilerPath &&
        saved.customArgs.length === requested.customArgs.length &&
        saved.customArgs.every((arg, i) => arg === requested.customArgs[i]);
      if (accepted && customArgs !== undefined && customCompilerPath !== undefined)
        setLegacyBuildSettings(null);
      return accepted;
    };
    profileWrites.current = profileWrites.current.then(save).catch((error) => {
      console.error("Failed to save LaTeX build settings:", error);
      return false;
    });
    return profileWrites.current;
  }, []);

  const setMainFile = useCallback(
    (mainFile: string | null) => {
      void updateSettings({ mainFile });
    },
    [updateSettings],
  );

  const resetSettings = useCallback(() => {
    void updateSettings(DEFAULT_LATEX_SETTINGS);
  }, [updateSettings]);

  // Detect main file in the project directory
  const detectMainFile = useCallback(
    async (projectPath: string): Promise<MainFileDetectionResult | null> => {
      if (!projectPath) return null;

      setIsDetecting(true);
      try {
        const result = await invoke<MainFileDetectionResult>("latex_detect_main_file", {
          directory: projectPath,
          configuredMainFile: settings.mainFile,
        });

        setDetectionResult(result);

        if (result.main_file && !result.needs_user_input) {
          setMainFile(result.main_file);
        }

        return result;
      } catch (error) {
        console.error("Failed to detect main file:", error);
        return null;
      } finally {
        setIsDetecting(false);
      }
    },
    [settings.mainFile, setMainFile],
  );

  const getEffectiveMainFile = useCallback(
    async (projectPath: string): Promise<string | null> => {
      if (settings.mainFile) {
        const result = await detectMainFile(projectPath);
        if (result?.main_file) {
          return result.main_file;
        }
      }

      const result = await detectMainFile(projectPath);
      return result?.main_file || null;
    },
    [settings.mainFile, detectMainFile],
  );

  return {
    settings,
    legacyBuildSettings,
    updateSettings,
    setMainFile,
    resetSettings,
    detectionResult,
    isDetecting,
    detectMainFile,
    getEffectiveMainFile,
  };
}
