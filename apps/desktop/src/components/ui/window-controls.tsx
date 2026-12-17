"use client";

import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { platform } from "@tauri-apps/plugin-os";
import { useEffect, useState } from "react";

export type WindowChrome = "native" | "windows" | "linux";

/**
 * Which window controls the app draws itself. macOS keeps its native traffic lights in the
 * top bar; Windows and Linux run without system decorations (unless the user opted back in
 * with ORCHESTRATEX_NATIVE_TITLEBAR=1), so the top bar doubles as the title bar.
 */
export function useWindowChrome(): WindowChrome {
  const [chrome, setChrome] = useState<WindowChrome>("native");
  useEffect(() => {
    if (!isTauri()) return;
    let os: string;
    try {
      os = platform();
    } catch {
      return;
    }
    if (os !== "windows" && os !== "linux") return;
    let cancelled = false;
    void getCurrentWindow()
      .isDecorated()
      .then((decorated) => {
        if (!cancelled && !decorated) setChrome(os === "windows" ? "windows" : "linux");
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  return chrome;
}

function useMaximized() {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    const window = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    const refresh = () =>
      void window
        .isMaximized()
        .then((value) => !cancelled && setMaximized(value))
        .catch(() => {});
    refresh();
    void window
      .onResized(refresh)
      .then((stop) => {
        if (cancelled) stop();
        else unlisten = stop;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);
  return maximized;
}

const GLYPH = "size-2.5";

/** Minimize, maximize and close, drawn to match each platform's conventions. */
export function WindowControls({ chrome }: { chrome: Exclude<WindowChrome, "native"> }) {
  const maximized = useMaximized();
  const window = getCurrentWindow();
  const controls = [
    {
      label: "Minimize",
      onClick: () => void window.minimize(),
      glyph: <path d="M1 5.5h8" />,
    },
    {
      label: maximized ? "Restore" : "Maximize",
      onClick: () => void window.toggleMaximize(),
      glyph: maximized ? (
        <>
          <rect x="1" y="3" width="6" height="6" />
          <path d="M3 3V1h6v6H7" />
        </>
      ) : (
        <rect x="1" y="1" width="8" height="8" />
      ),
    },
    {
      label: "Close",
      onClick: () => void window.close(),
      glyph: <path d="M1 1l8 8M9 1l-8 8" />,
      close: true,
    },
  ];

  if (chrome === "windows") {
    // Match the system caption buttons (and apps that use them, such as Electron's title bar
    // overlay): 46px wide, the full height of the top bar from the window's top edge, with the
    // Segoe Fluent Icons glyphs Windows itself draws (Segoe MDL2 Assets on Windows 10).
    const windowsGlyph: Record<string, string> = {
      Minimize: "\uE921",
      Maximize: "\uE922",
      Restore: "\uE923",
      Close: "\uE8BB",
    };
    return (
      <fieldset
        className="m-0 ml-1.5 flex h-full min-w-0 shrink-0 self-stretch border-0 p-0"
        aria-label="Window controls"
      >
        {controls.map(({ label, onClick, close }) => (
          <button
            key={label}
            type="button"
            aria-label={label}
            title={label}
            onClick={onClick}
            className={`grid h-full w-[46px] place-items-center text-foreground transition-colors duration-100 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent ${close ? "hover:bg-[#c42b1c] hover:text-white active:bg-[#c42b1c]/90" : "hover:bg-foreground/[0.06] active:bg-foreground/[0.04]"}`}
          >
            <span
              aria-hidden="true"
              className="text-[10px] leading-none"
              style={{ fontFamily: '"Segoe Fluent Icons", "Segoe MDL2 Assets"' }}
            >
              {windowsGlyph[label]}
            </span>
          </button>
        ))}
      </fieldset>
    );
  }

  return (
    <fieldset
      className="m-0 ml-2 flex min-w-0 shrink-0 items-center gap-2 border-0 p-0 pr-1"
      aria-label="Window controls"
    >
      {controls.map(({ label, onClick, glyph }) => (
        <button
          key={label}
          type="button"
          aria-label={label}
          title={label}
          onClick={onClick}
          className="grid size-6 place-items-center rounded-full bg-sunken text-foreground hover:bg-subtle focus-visible:outline-2 focus-visible:outline-accent"
        >
          <svg
            viewBox="0 0 10 10"
            className={GLYPH}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            aria-hidden="true"
          >
            {glyph}
          </svg>
        </button>
      ))}
    </fieldset>
  );
}
