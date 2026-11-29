"use client";

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { FitAddon } from "@xterm/addon-fit";
import { type ITheme, Terminal as XTerm } from "@xterm/xterm";
import { useTheme } from "next-themes";
import { memo, useEffect, useRef, useState } from "react";
import { useToast } from "@/components/ui/toast";
import { resolveTerminalFontFamily } from "@/lib/editor/font-stacks";

function readTerminalTheme(): ITheme {
  const styles = getComputedStyle(document.documentElement);
  const token = (name: string) => styles.getPropertyValue(`--${name}`).trim();
  const ansi = [
    "black",
    "red",
    "green",
    "yellow",
    "blue",
    "magenta",
    "cyan",
    "white",
    "brightBlack",
    "brightRed",
    "brightGreen",
    "brightYellow",
    "brightBlue",
    "brightMagenta",
    "brightCyan",
    "brightWhite",
  ];
  return {
    background: token("editor-background"),
    foreground: token("editor-text"),
    cursor: token("editor-text"),
    cursorAccent: token("editor-background"),
    selectionBackground: token("editor-selection"),
    selectionForeground: token("editor-text"),
    ...Object.fromEntries(
      ansi.map((key) => [
        key,
        token(`terminal-ansi-${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`),
      ]),
    ),
  };
}

type Props = {
  projectPath?: string;
  shellMode?: "auto" | "custom";
  customShell?: string;
  fontFamily?: string;
  fontSize?: number;
  lineHeight?: number;
  className?: string;
  pendingCommand?: { id: number; command: string } | null;
  onPendingCommandSent?: () => void;
};

type XTermDisposable = {
  dispose: () => void;
};

export const Terminal = memo(function Terminal({
  projectPath,
  shellMode = "auto",
  customShell = "",
  fontFamily = "",
  fontSize = 13,
  lineHeight = 1.4,
  className = "",
  pendingCommand = null,
  onPendingCommandSent,
}: Props) {
  const { toast } = useToast();
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const ptyIdRef = useRef<string | null>(null);
  const pendingCommandRef = useRef<{ id: number; command: string } | null>(pendingCommand);
  const sentCommandIdRef = useRef<number | null>(null);
  const onPendingCommandSentRef = useRef(onPendingCommandSent);
  pendingCommandRef.current = pendingCommand;
  onPendingCommandSentRef.current = onPendingCommandSent;
  const fitAddonRef = useRef<FitAddon | null>(null);
  const themeRef = useRef<ITheme>({});
  const fontRef = useRef({
    fontFamily: resolveTerminalFontFamily(fontFamily),
    fontSize,
    lineHeight,
  });
  // Client-side mount check - intentionally set in effect for hydration safety
  const [restartCount, setRestartCount] = useState(0);
  const [terminalError, setTerminalError] = useState<string | null>(null);
  const [mounted, setMounted] = useState(false);
  const { resolvedTheme } = useTheme();

  useEffect(() => {
    setMounted(true);
  }, []);

  // Reactively update terminal theme when app mode changes
  useEffect(() => {
    void resolvedTheme;
    const nextTheme = readTerminalTheme();
    themeRef.current = nextTheme;

    if (termRef.current) {
      termRef.current.options.theme = nextTheme;
    }
  }, [resolvedTheme]);

  useEffect(() => {
    const nextFont = {
      fontFamily: resolveTerminalFontFamily(fontFamily),
      fontSize,
      lineHeight,
    };
    fontRef.current = nextFont;

    if (termRef.current) {
      termRef.current.options.fontFamily = nextFont.fontFamily;
      termRef.current.options.fontSize = nextFont.fontSize;
      termRef.current.options.lineHeight = nextFont.lineHeight;
      fitAddonRef.current?.fit();
    }
  }, [fontFamily, fontSize, lineHeight]);

  useEffect(() => {
    // A restart opens a fresh terminal session with the current shell settings.
    void restartCount;
    if (!mounted || !containerRef.current || !projectPath) return;
    setTerminalError(null);

    const preferredShell =
      shellMode === "custom" && customShell.trim().length > 0 ? customShell.trim() : null;

    // Track cleanup state to prevent zombie processes
    let isCleanedUp = false;
    let ptyId: string | null = null;
    let unlistenOutput: UnlistenFn | null = null;
    let unlistenExit: UnlistenFn | null = null;
    let dataDisposable: XTermDisposable | null = null;
    let resizeDisposable: XTermDisposable | null = null;
    let fitFrameId: number | null = null;
    const pendingOutput = new Map<string, string[]>();
    const pendingExit = new Map<string, number>();

    const term = new XTerm({
      fontFamily: fontRef.current.fontFamily,
      fontSize: fontRef.current.fontSize,
      lineHeight: fontRef.current.lineHeight,
      letterSpacing: 0,
      theme: themeRef.current,
      cursorBlink: true,
      cursorStyle: "block",
      scrollback: 10000,
      screenReaderMode: false,
      minimumContrastRatio: 4.5,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(containerRef.current);
    fitAddon.fit();

    termRef.current = term;
    fitAddonRef.current = fitAddon;

    const reportFailure = (message: string) => {
      if (!isCleanedUp) setTerminalError(message);
    };

    const setup = async () => {
      try {
        // Check if already cleaned up before spawning
        if (isCleanedUp) return;

        unlistenOutput = await listen<{ id: string; data: string }>("pty-output", (event) => {
          if (isCleanedUp) {
            return;
          }

          const { id, data } = event.payload;
          if (id === ptyId) {
            term.write(data);
            return;
          }

          if (ptyId === null) {
            const bufferedOutput = pendingOutput.get(id) ?? [];
            bufferedOutput.push(data);
            pendingOutput.set(id, bufferedOutput);
          }
        });

        // Check again after async operation
        if (isCleanedUp) {
          unlistenOutput?.();
          return;
        }

        unlistenExit = await listen<{ id: string; code: number }>("pty-exit", (event) => {
          if (isCleanedUp) {
            return;
          }

          const { id, code } = event.payload;
          if (id === ptyId) {
            term.write(`\r\n[Process exited with code ${code}]\r\n`);
            ptyId = null;
            ptyIdRef.current = null;
            reportFailure("Terminal session ended.");
            return;
          }

          if (ptyId === null) {
            pendingExit.set(id, code);
          }
        });

        // Check again after async operation
        if (isCleanedUp) {
          unlistenOutput?.();
          unlistenExit?.();
          return;
        }

        dataDisposable = term.onData((data) => {
          if (ptyId && !isCleanedUp) {
            void invoke("write_pty", { id: ptyId, data }).catch(() =>
              reportFailure("Couldn’t send input to the terminal."),
            );
          }
        });

        resizeDisposable = term.onResize(({ cols, rows }) => {
          if (ptyId && !isCleanedUp) {
            void invoke("resize_pty", { id: ptyId, cols, rows }).catch(() =>
              reportFailure("Couldn’t resize the terminal."),
            );
          }
        });

        const spawnedPtyId = await invoke<string>("spawn_pty", {
          cwd: projectPath,
          cols: term.cols,
          rows: term.rows,
          shell: preferredShell,
        });

        // Check again after async operation
        if (isCleanedUp) {
          // Component unmounted during spawn - kill the orphan process
          void invoke("kill_pty", { id: spawnedPtyId }).catch(() =>
            toast(
              "Couldn’t close the terminal. If it’s still running, close it from your system.",
              "error",
            ),
          );
          return;
        }

        ptyId = spawnedPtyId;
        ptyIdRef.current = spawnedPtyId;

        if (
          pendingCommandRef.current &&
          sentCommandIdRef.current !== pendingCommandRef.current.id
        ) {
          const cmd = pendingCommandRef.current;
          sentCommandIdRef.current = cmd.id;
          setTimeout(() => {
            if (ptyIdRef.current === spawnedPtyId && !isCleanedUp) {
              void invoke("write_pty", {
                id: spawnedPtyId,
                data: `${cmd.command}\r`,
              })
                .then(() => {
                  onPendingCommandSentRef.current?.();
                })
                .catch(() => {
                  sentCommandIdRef.current = null;
                  reportFailure("Couldn’t send the command to the terminal.");
                });
            }
          }, 250);
        }

        const bufferedOutput = pendingOutput.get(spawnedPtyId);
        if (bufferedOutput) {
          for (const data of bufferedOutput) {
            term.write(data);
          }
          pendingOutput.delete(spawnedPtyId);
        }

        const exitCode = pendingExit.get(spawnedPtyId);
        if (exitCode !== undefined) {
          term.write(`\r\n[Process exited with code ${exitCode}]\r\n`);
          ptyId = null;
          ptyIdRef.current = null;
          reportFailure("Terminal session ended.");
          pendingExit.delete(spawnedPtyId);
        }
      } catch (err) {
        reportFailure("Couldn’t start the terminal. Check the shell setting and try again.");
        if (!isCleanedUp) console.error("Failed to start terminal:", err);
      }
    };

    setup();

    const fitTerminal = () => {
      if (fitFrameId !== null) {
        return;
      }

      fitFrameId = window.requestAnimationFrame(() => {
        fitFrameId = null;
        fitAddonRef.current?.fit();
      });
    };

    window.addEventListener("resize", fitTerminal);

    const resizeObserver = new ResizeObserver(() => {
      fitTerminal();
    });
    if (containerRef.current) {
      resizeObserver.observe(containerRef.current);
    }

    return () => {
      // Mark as cleaned up FIRST to prevent race conditions
      isCleanedUp = true;

      window.removeEventListener("resize", fitTerminal);
      resizeObserver.disconnect();
      if (fitFrameId !== null) {
        window.cancelAnimationFrame(fitFrameId);
      }

      // Clean up listeners
      unlistenOutput?.();
      unlistenExit?.();
      dataDisposable?.dispose();
      resizeDisposable?.dispose();

      // Kill PTY process if it exists
      ptyIdRef.current = null;
      if (ptyId) {
        void invoke("kill_pty", { id: ptyId }).catch(() =>
          toast(
            "Couldn’t close the terminal. If it’s still running, close it from your system.",
            "error",
          ),
        );
      }

      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
    };
  }, [mounted, projectPath, shellMode, customShell, restartCount, toast]);

  // Write pending command immediately when PTY is already running
  useEffect(() => {
    if (!pendingCommand || sentCommandIdRef.current === pendingCommand.id) return;
    const activePty = ptyIdRef.current;
    if (!activePty) return;
    sentCommandIdRef.current = pendingCommand.id;
    void invoke("write_pty", {
      id: activePty,
      data: `${pendingCommand.command}\r`,
    })
      .then(() => {
        onPendingCommandSentRef.current?.();
      })
      .catch(() => {
        if (ptyIdRef.current !== activePty) return;
        sentCommandIdRef.current = null;
        setTerminalError("Couldn’t send the command to the terminal.");
      });
  }, [pendingCommand]);

  if (!mounted) {
    return (
      <div className={`bg-background ${className}`}>
        <div className="p-4 text-sm text-muted">Loading terminal...</div>
      </div>
    );
  }

  if (!projectPath) {
    return (
      <div className={`bg-background flex items-center justify-center ${className}`}>
        <span className="text-sm text-muted">Open a project to use terminal</span>
      </div>
    );
  }

  return (
    <div className={`flex min-h-0 flex-col bg-background ${className}`}>
      {terminalError && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-panel px-3 py-1 text-xs">
          <span role="alert" className="text-error">
            {terminalError}
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm whitespace-nowrap"
            onClick={() => {
              setTerminalError(null);
              setRestartCount((count) => count + 1);
            }}
          >
            Restart terminal
          </button>
        </div>
      )}
      <div ref={containerRef} className="terminal-xterm min-h-0 w-full flex-1 p-2" />
    </div>
  );
});
