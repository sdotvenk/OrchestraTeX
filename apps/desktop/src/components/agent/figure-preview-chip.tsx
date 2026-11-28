"use client";

import { convertFileSrc } from "@tauri-apps/api/core";
import Image from "next/image";
import { useEffect, useRef, useState } from "react";

export type FigurePreviewStatus = "ready" | "too_large" | "error";

export function FigurePreviewChip({
  path,
  figureRoot,
  showThumbnail,
  onFileClick,
  initialStatus = "ready",
}: {
  path: string;
  figureRoot: string;
  showThumbnail: boolean;
  onFileClick?: (path: string) => void;
  initialStatus?: FigurePreviewStatus;
}) {
  const canPreviewImage = showThumbnail && !/\.pdf$/i.test(path);
  const src = canPreviewImage
    ? convertFileSrc(`${figureRoot.replace(/[\\/]+$/, "")}/${path}`, "project-asset")
    : null;
  const [status, setStatus] = useState<FigurePreviewStatus>(initialStatus);
  const mountedRef = useRef(true);
  const activeSrcRef = useRef(src);

  useEffect(() => {
    mountedRef.current = true;
    activeSrcRef.current = src;
    setStatus(initialStatus);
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
    <button
      type="button"
      onClick={() => onFileClick?.(path)}
      className="max-w-48 rounded-lg border border-border bg-subtle p-1 text-left text-xs text-foreground"
      title={path}
    >
      {src && status === "ready" && (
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
  );
}
