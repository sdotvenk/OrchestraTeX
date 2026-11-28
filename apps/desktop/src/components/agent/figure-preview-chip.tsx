"use client";

import { convertFileSrc } from "@tauri-apps/api/core";
import dynamic from "next/dynamic";
import Image from "next/image";
import { useEffect, useRef, useState } from "react";

const PdfViewer = dynamic(
  () => import("@/components/editor/pdf-viewer").then((module) => module.PdfViewer),
  { ssr: false },
);

export type FigurePreviewStatus = "ready" | "too_large" | "error";

export function FigurePreviewChip({
  path,
  figureRoot,
  showThumbnail,
  worktree = false,
  onFileClick,
  initialStatus = "ready",
}: {
  path: string;
  figureRoot: string;
  showThumbnail: boolean;
  worktree?: boolean;
  onFileClick?: (path: string) => void;
  initialStatus?: FigurePreviewStatus;
}) {
  const canPreviewImage = showThumbnail && !/\.pdf$/i.test(path);
  const src = showThumbnail
    ? convertFileSrc(`${figureRoot.replace(/[\\/]+$/, "")}/${path}`, "project-asset")
    : null;
  const [expanded, setExpanded] = useState(false);
  const [status, setStatus] = useState<FigurePreviewStatus>(initialStatus);
  const mountedRef = useRef(true);
  const activeSrcRef = useRef(src);

  useEffect(() => {
    mountedRef.current = true;
    activeSrcRef.current = src;
    setStatus(initialStatus);
    setExpanded(false);
    return () => {
      mountedRef.current = false;
    };
  }, [src, initialStatus]);

  const handleImageError = () => {
    if (!src) return;
    const requestSrc = src;
    void fetch(requestSrc, { method: "HEAD" })
      .then((response) => {
        if (!mountedRef.current || activeSrcRef.current !== requestSrc) return;
        setStatus(response.status === 413 ? "too_large" : "error");
      })
      .catch(() => {
        if (!mountedRef.current || activeSrcRef.current !== requestSrc) return;
        setStatus("error");
      });
  };

  return (
    <div>
      <button
        type="button"
        onClick={() => {
          if (worktree) setExpanded(!expanded);
          else onFileClick?.(path);
        }}
        aria-expanded={worktree ? expanded : undefined}
        className="max-w-48 rounded-lg border border-border bg-subtle p-1 text-left text-xs text-foreground"
        title={path}
      >
        {src && canPreviewImage && status === "ready" && (
          <Image
            unoptimized
            loading="lazy"
            decoding="async"
            src={src}
            alt={path}
            width={160}
            height={100}
            onError={handleImageError}
            className="max-h-28 w-auto rounded object-contain"
          />
        )}
        <span className="block truncate font-mono">{path}</span>
        {status === "too_large" && (
          <span className="block text-[11px] text-muted">too large to preview</span>
        )}
      </button>
      {worktree &&
        expanded &&
        src &&
        status === "ready" &&
        (canPreviewImage ? (
          <Image
            unoptimized
            src={src}
            alt={path}
            width={640}
            height={480}
            onError={handleImageError}
            className="mt-2 max-h-96 w-auto max-w-full object-contain"
          />
        ) : (
          <div className="mt-2 h-96 w-72">
            <PdfViewer src={src} compactToolbar />
          </div>
        ))}
    </div>
  );
}
