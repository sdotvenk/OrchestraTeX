"use client";

import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect } from "react";

/**
 * Intercepts external links and opens them in system browser instead of WebView.
 * Required because Tauri WebView lacks cookies/sessions for OAuth flows.
 */
export function ExternalLinkHandler() {
  useEffect(() => {
    if (!isTauri()) return;

    const handleClick = async (e: MouseEvent) => {
      if (!(e.target instanceof Element) || e.target.closest("button")) return;
      const target = e.target;
      const anchor = target.closest("a");

      if (!anchor) return;

      const href = anchor.getAttribute("href");
      if (!href) return;

      const isExternal = href.startsWith("http://") || href.startsWith("https://");
      let isSameOrigin = false;
      try {
        isSameOrigin = isExternal && new URL(href).origin === window.location.origin;
      } catch {
        isSameOrigin = false;
      }

      if (isExternal && !isSameOrigin) {
        e.preventDefault();
        e.stopPropagation();

        try {
          await invoke("plugin:opener|open_url", { url: href });
        } catch (err) {
          console.error("Failed to open external link:", err);
        }
      }
    };

    const originalWindowOpen = window.open;
    window.open = (url?: string | URL, target?: string, features?: string) => {
      const urlString = url?.toString() ?? "";
      const isExternal = urlString.startsWith("http://") || urlString.startsWith("https://");
      let isSameOrigin = false;
      try {
        isSameOrigin = isExternal && new URL(urlString).origin === window.location.origin;
      } catch {
        isSameOrigin = false;
      }

      if (isExternal && !isSameOrigin) {
        void invoke("plugin:opener|open_url", { url: urlString }).catch(console.error);
        return null;
      }

      return originalWindowOpen.call(window, url, target, features);
    };

    document.addEventListener("click", handleClick, true);

    return () => {
      document.removeEventListener("click", handleClick, true);
      window.open = originalWindowOpen;
    };
  }, []);

  return null;
}
