"use client";

import { Crosshair, MagnifyingGlassMinus, MagnifyingGlassPlus } from "@phosphor-icons/react";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Document, Page, pdfjs } from "react-pdf";
import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";
import { type CommentMarker, markerPosition } from "@/lib/comments/markers";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

export interface PdfHighlightTarget {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  nonce: number;
  pdfPath?: string;
}

export interface PdfViewerControls {
  prevPage: () => void;
  nextPage: () => void;
  setFitWidth: () => void;
  setFitPage: () => void;
  zoomIn: () => void;
  zoomOut: () => void;
}

type Props = {
  src?: string;
  pdfData?: Uint8Array | null;
  refreshKey?: number;
  artifactId?: string;
  canDisplay?: (artifactId: string) => boolean;
  onDisplayed?: (artifactId: string) => void;
  onLoadError?: (artifactId: string, error: Error) => void;
  onArtifactSynctexClick?: (
    artifactId: string,
    page: number,
    x: number,
    y: number,
    addComment: boolean,
  ) => void;
  onSynctexClick?: (page: number, x: number, y: number, addComment?: boolean) => void;
  highlightTarget?: PdfHighlightTarget | null;
  commentMarkers?: CommentMarker[];
  onCommentMarkerClick?: (id: string) => void;
  commentMode?: boolean;
  compactToolbar?: boolean;
  hideToolbar?: boolean;
  onStateChange?: (state: {
    currentPage: number;
    numPages: number;
    fitMode: "custom" | "width" | "page";
    scale: number;
  }) => void;
  controlRef?: React.MutableRefObject<PdfViewerControls | null>;
};

interface DocumentSlot {
  key: number;
  file: string | { data: Uint8Array };
  artifactId?: string;
}

interface PageSize {
  width: number;
  height: number;
}

interface DocumentInfo {
  pages: number;
  firstPage: PageSize;
}

const LETTER_PAGE = { width: 612, height: 792 };
let nextSlotKey = 0;

function getPageElement(layer: HTMLDivElement | null, page: number) {
  return layer?.querySelector<HTMLDivElement>(`[data-preview-page="${page}"]`) ?? null;
}

function pageViewport(page: PDFPageProxy) {
  return page.getViewport({ scale: 1 });
}

interface PdfLayerProps {
  slot: DocumentSlot;
  commentMode: boolean;
  active: boolean;
  scale: number;
  targetPage: number;
  stagedNeighbors: { before: number; after: number };
  viewportHeight: number;
  activeLayerRef: React.RefObject<HTMLDivElement | null>;
  highlight: PdfHighlightTarget | null;
  commentMarkers: CommentMarker[];
  onCommentMarkerClick?: (id: string) => void;
  onReady: (slot: DocumentSlot, info: DocumentInfo, page: number) => void;
  onError: (slot: DocumentSlot, error: Error) => void;
  onClick: (slot: DocumentSlot, page: number, x: number, y: number, addComment: boolean) => void;
}

function PdfLayer({
  slot,
  commentMode,
  active,
  scale,
  targetPage,
  stagedNeighbors,
  viewportHeight,
  activeLayerRef,
  highlight,
  commentMarkers,
  onCommentMarkerClick,
  onReady,
  onError,
  onClick,
}: PdfLayerProps) {
  const [info, setInfo] = useState<DocumentInfo | null>(null);
  const pageProxies = useRef(new Map<number, PDFPageProxy>());
  const [, setPageProxyVersion] = useState(0);
  const rendered = useRef(new Map<number, number>());
  const mounted = useRef(false);
  const commentClickAt = useRef(0);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const loadDocument = async (document: PDFDocumentProxy) => {
    try {
      const first = await document.getPage(1);
      if (!mounted.current) return;
      pageProxies.current.set(1, first);
      const { width, height } = pageViewport(first);
      setInfo({ pages: document.numPages, firstPage: { width, height } });
    } catch (error) {
      if (mounted.current) onError(slot, error instanceof Error ? error : new Error(String(error)));
    }
  };
  const anchorPage = Math.min(targetPage, info?.pages ?? 1);
  const pagesInViewport = Math.ceil(
    viewportHeight / ((info?.firstPage.height ?? LETTER_PAGE.height) * scale + 16),
  );
  const firstStagedPage = Math.max(1, anchorPage - stagedNeighbors.before);
  const lastStagedPage = Math.min(
    info?.pages ?? 1,
    anchorPage + Math.max(stagedNeighbors.after, pagesInViewport - 1),
  );

  const notifyIfReady = () => {
    if (!mounted.current || active || !info) return;
    for (let page = firstStagedPage; page <= lastStagedPage; page++) {
      if (rendered.current.get(page) !== scale) return;
    }
    onReady(slot, info, anchorPage);
  };

  // A previously rendered page can become the anchor as the user scrolls during staging.
  useLayoutEffect(() => {
    if (!active) {
      for (const page of rendered.current.keys()) {
        if (page < firstStagedPage || page > lastStagedPage) rendered.current.delete(page);
      }
    }
    notifyIfReady();
  });

  const syncClick = (event: React.MouseEvent<HTMLDivElement>, pageNumber: number) => {
    const page = pageProxies.current.get(pageNumber);
    if (!page) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const viewport = page.getViewport({ scale });
    const [pdfX, pdfY] = viewport.convertToPdfPoint(
      ((event.clientX - rect.left) / rect.width) * viewport.width,
      ((event.clientY - rect.top) / rect.height) * viewport.height,
    );
    const [x, y] = page.getViewport({ scale: 1, rotation: 0 }).convertToViewportPoint(pdfX, pdfY);
    if (x !== undefined && y !== undefined)
      onClick(slot, pageNumber, x, y, event.altKey || commentMode);
  };

  return (
    <div
      ref={active ? activeLayerRef : undefined}
      aria-hidden={!active}
      inert={!active}
      className={
        active
          ? "flex flex-col items-center"
          : "absolute inset-0 h-full overflow-hidden opacity-0 pointer-events-none flex flex-col items-center"
      }
    >
      <Document
        file={slot.file}
        onLoadSuccess={loadDocument}
        onLoadError={(error) => onError(slot, error)}
        onSourceError={(error) => onError(slot, error)}
        loading={null}
        error={null}
      >
        {info &&
          Array.from({ length: info.pages }, (_, index) => {
            const pageNumber = index + 1;
            const render =
              active || (pageNumber >= firstStagedPage && pageNumber <= lastStagedPage);
            const proxy = pageProxies.current.get(pageNumber);
            const dims = proxy ? pageViewport(proxy) : info.firstPage;
            const target =
              active &&
              highlight?.page === pageNumber &&
              (!highlight.pdfPath || highlight.pdfPath === slot.artifactId)
                ? highlight
                : null;
            let highlightBox: { left: number; top: number; width: number; height: number } | null =
              null;
            if (target && proxy) {
              const unrotated = proxy.getViewport({ scale: 1, rotation: 0 });
              const viewport = proxy.getViewport({ scale });
              const [x1, y1] = unrotated.convertToPdfPoint(target.x, target.y - target.height);
              const [x2, y2] = unrotated.convertToPdfPoint(target.x + target.width, target.y);
              const [left, top, right, bottom] = viewport.convertToViewportRectangle([
                x1,
                y1,
                x2,
                y2,
              ]);
              if (
                left !== undefined &&
                top !== undefined &&
                right !== undefined &&
                bottom !== undefined
              ) {
                highlightBox = {
                  left: Math.max(0, Math.min(left, right) - 4),
                  top: Math.max(0, Math.min(top, bottom) - 2),
                  width: Math.max(48, Math.abs(right - left) + 8),
                  height: Math.max(16, Math.abs(bottom - top) + 6),
                };
              }
            }
            return (
              <div
                key={pageNumber}
                role="document"
                data-preview-page={pageNumber}
                onDoubleClick={(event) => {
                  if (Date.now() - commentClickAt.current < 1000) {
                    event.preventDefault();
                    return;
                  }
                  syncClick(event, pageNumber);
                }}
                onMouseUp={(event) => {
                  if (event.detail > 1 && Date.now() - commentClickAt.current < 1000) return;
                  if (commentMode || event.metaKey || event.ctrlKey || event.altKey) {
                    if (commentMode || event.altKey) commentClickAt.current = Date.now();
                    event.preventDefault();
                    syncClick(event, pageNumber);
                  }
                }}
                className="mb-4 relative bg-white shadow-sm border border-border/60"
                style={{ width: dims.width * scale + 2, minHeight: dims.height * scale + 2 }}
              >
                {render && (
                  <Page
                    pageNumber={pageNumber}
                    scale={scale}
                    onLoadSuccess={(page) => {
                      if (!pageProxies.current.has(pageNumber)) {
                        pageProxies.current.set(pageNumber, page);
                        setPageProxyVersion((version) => version + 1);
                      }
                    }}
                    onRenderSuccess={() => {
                      rendered.current.set(pageNumber, scale);
                      notifyIfReady();
                    }}
                    onLoadError={(error) => onError(slot, error)}
                    onRenderError={(error) => onError(slot, error)}
                  />
                )}
                {active &&
                  proxy &&
                  commentMarkers
                    .filter(
                      (marker) => marker.page === pageNumber && marker.pdfPath === slot.artifactId,
                    )
                    .map((marker) => {
                      const position = markerPosition(
                        marker,
                        proxy.getViewport({ scale: 1, rotation: 0 }),
                        proxy.getViewport({ scale }),
                      );
                      return (
                        position && (
                          <button
                            key={marker.id}
                            type="button"
                            aria-label={`Open comment on page ${marker.page}`}
                            title="Open comment"
                            className="absolute z-20 size-4 rounded-full bg-primary text-primary-foreground border border-panel"
                            style={{
                              left: position.left,
                              top: position.top,
                              transform: "translate(-50%, -50%)",
                            }}
                            onMouseUp={(event) => event.stopPropagation()}
                            onDoubleClick={(event) => event.stopPropagation()}
                            onClick={(event) => {
                              event.stopPropagation();
                              onCommentMarkerClick?.(marker.id);
                            }}
                          />
                        )
                      );
                    })}
                {highlightBox && (
                  <div
                    className="pointer-events-none absolute border-2 border-foreground bg-accent-dark/30 animate-pulse z-10"
                    style={highlightBox}
                  >
                    <Crosshair className="size-3 text-foreground" aria-hidden="true" />
                  </div>
                )}
              </div>
            );
          })}
      </Document>
    </div>
  );
}

export const PdfViewer = memo(function PdfViewer({
  src,
  pdfData,
  refreshKey = 0,
  artifactId,
  canDisplay,
  onDisplayed,
  onLoadError,
  onArtifactSynctexClick,
  onSynctexClick,
  highlightTarget,
  commentMarkers = [],
  onCommentMarkerClick,
  commentMode = false,
  compactToolbar = false,
  hideToolbar = false,
  onStateChange,
  controlRef,
}: Props) {
  const [visible, setVisible] = useState<{ slot: DocumentSlot; info: DocumentInfo } | null>(null);
  const [failedSlot, setFailedSlot] = useState<number | null>(null);
  const [stagedViewport, setStagedViewport] = useState({ before: 0, after: 0, height: 0 });
  const numPages = visible?.info.pages ?? 0;
  const [currentPage, setCurrentPage] = useState<number>(1);
  const currentPageRef = useRef(1);
  currentPageRef.current = currentPage;
  const [pageInput, setPageInput] = useState<string>("1");
  const [scale, setScale] = useState<number>(1.0);
  const [fitMode, setFitMode] = useState<"custom" | "width" | "page">("width");
  const pageBaseSize = visible?.info.firstPage ?? LETTER_PAGE;
  const [activeHighlight, setActiveHighlight] = useState<PdfHighlightTarget | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const visibleLayerRef = useRef<HTMLDivElement>(null);
  const fitOptionsRef = useRef<HTMLDetailsElement>(null);
  const anchorRef = useRef<{ page: number; offset: number; left: number } | null>(null);

  useEffect(() => {
    const dismissFitOptions = (event: PointerEvent) => {
      const options = fitOptionsRef.current;
      if (options?.open && event.target instanceof Node && !options.contains(event.target)) {
        options.open = false;
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      const options = fitOptionsRef.current;
      if (event.key !== "Escape" || !options?.open) return;
      event.preventDefault();
      options.open = false;
      options.querySelector("summary")?.focus();
    };
    document.addEventListener("pointerdown", dismissFitOptions);
    window.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("pointerdown", dismissFitOptions);
      window.removeEventListener("keydown", handleEscape);
    };
  }, []);

  // Clone Uint8Array so PDF.js worker transfer cannot detach caller state.
  const incoming = useMemo<DocumentSlot | null>(() => {
    let file: DocumentSlot["file"];
    if (pdfData?.byteLength) file = { data: new Uint8Array(pdfData) };
    else if (src) {
      const sep = src.includes("?") ? "&" : "?";
      file = refreshKey > 0 ? `${src}${sep}_r=${refreshKey}` : src;
    } else {
      return null;
    }
    nextSlotKey += 1;
    return { key: nextSlotKey, file, artifactId };
  }, [artifactId, pdfData, refreshKey, src]);
  const staging =
    incoming &&
    incoming.key !== visible?.slot.key &&
    (!incoming.artifactId || incoming.artifactId !== visible?.slot.artifactId) &&
    incoming.key !== failedSlot
      ? incoming
      : null;

  const updateStagedViewport = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const viewport = container.getBoundingClientRect();
    const anchorPage = currentPageRef.current;
    let first = anchorPage;
    let last = anchorPage;
    while (first > 1) {
      const previous = getPageElement(visibleLayerRef.current, first - 1);
      if (!previous || previous.getBoundingClientRect().bottom <= viewport.top) break;
      first--;
    }
    while (last < numPages) {
      const next = getPageElement(visibleLayerRef.current, last + 1);
      if (!next || next.getBoundingClientRect().top >= viewport.bottom) break;
      last++;
    }
    const before = anchorPage - first;
    const after = last - anchorPage;
    const height = container.clientHeight;
    setStagedViewport((previous) =>
      previous.before === before && previous.after === after && previous.height === height
        ? previous
        : { before, after, height },
    );
  }, [numPages]);

  useLayoutEffect(() => {
    if (staging && currentPage > 0 && scale > 0) updateStagedViewport();
  }, [currentPage, scale, staging, updateStagedViewport]);

  const activate = (slot: DocumentSlot, info: DocumentInfo, page: number) => {
    if (staging?.key !== slot.key || anchorRef.current) return;
    if (slot.artifactId && canDisplay && !canDisplay(slot.artifactId)) return;
    const container = containerRef.current;
    const oldPage = getPageElement(visibleLayerRef.current, currentPageRef.current);
    const viewportTop = container?.getBoundingClientRect().top ?? 0;
    const bounds = oldPage?.getBoundingClientRect();
    anchorRef.current = {
      page,
      offset: bounds ? (viewportTop + 16 - bounds.top) / bounds.height : 0,
      left: container?.scrollLeft ?? 0,
    };
    setCurrentPage(page);
    setPageInput(String(page));
    setVisible({ slot, info });
  };

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const container = containerRef.current;
    if (!anchor || !container || !visible) return;
    const newPage = getPageElement(visibleLayerRef.current, anchor.page);
    if (newPage) {
      const bounds = newPage.getBoundingClientRect();
      const offset = bounds.top - container.getBoundingClientRect().top;
      container.scrollTop += offset + bounds.height * anchor.offset - 16;
      container.scrollLeft = anchor.left;
    }
    anchorRef.current = null;
    if (visible.slot.artifactId) onDisplayed?.(visible.slot.artifactId);
  }, [onDisplayed, visible]);

  const handleLoadError = (slot: DocumentSlot, error: Error) => {
    if (slot.key !== staging?.key) return;
    setFailedSlot(slot.key);
    if (slot.artifactId) onLoadError?.(slot.artifactId, error);
  };

  const computeFitScale = useCallback(
    (mode: "width" | "page", dims = pageBaseSize) => {
      const el = containerRef.current;
      if (!el) return;
      const availW = Math.max(180, el.clientWidth - 32);
      const availH = Math.max(180, el.clientHeight - 32);
      const widthScale = availW / Math.max(1, dims.width);
      const next =
        mode === "width" ? widthScale : Math.min(widthScale, availH / Math.max(1, dims.height));
      const clamped = Math.max(0.25, Math.min(4.0, Number(next.toFixed(3))));
      setScale(clamped);
    },
    [pageBaseSize],
  );

  // Recompute fit scale on resize when in fit-width / fit-page mode
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    if (fitMode === "width" || fitMode === "page") computeFitScale(fitMode);
    const observer = new ResizeObserver(() => {
      if (fitMode === "width" || fitMode === "page") {
        computeFitScale(fitMode);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [computeFitScale, fitMode]);

  // Track currently visible page using IntersectionObserver
  useEffect(() => {
    const root = containerRef.current;
    if (!root || !visible) return;

    const visibility = new Map<number, number>();
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const pageAttr = entry.target.getAttribute("data-preview-page");
          if (!pageAttr) continue;
          const pg = Number.parseInt(pageAttr, 10);
          if (!Number.isFinite(pg)) continue;
          visibility.set(pg, entry.intersectionRatio);
        }
        let bestPage = currentPageRef.current;
        let bestRatio = -1;
        for (const [pg, ratio] of visibility.entries()) {
          if (ratio > bestRatio) {
            bestRatio = ratio;
            bestPage = pg;
          }
        }
        if (bestRatio > 0 && bestPage !== currentPageRef.current) {
          currentPageRef.current = bestPage;
          setCurrentPage(bestPage);
          setPageInput(String(bestPage));
        }
      },
      { root, threshold: [0.1, 0.35, 0.65, 0.9] },
    );

    for (const el of visibleLayerRef.current?.querySelectorAll("[data-preview-page]") ?? []) {
      io.observe(el);
    }
    return () => io.disconnect();
  }, [visible]);

  // Forward SyncTeX highlight + scroll
  useEffect(() => {
    if (
      !highlightTarget ||
      (highlightTarget.pdfPath && highlightTarget.pdfPath !== visible?.slot.artifactId)
    ) {
      setActiveHighlight(null);
      return;
    }
    setActiveHighlight(highlightTarget);

    const targetPageEl = getPageElement(visibleLayerRef.current, highlightTarget.page);
    if (targetPageEl && containerRef.current) {
      const container = containerRef.current;
      const topInContainer =
        container.scrollTop +
        targetPageEl.getBoundingClientRect().top -
        container.getBoundingClientRect().top +
        Math.max(0, highlightTarget.y * scale - container.clientHeight * 0.35);
      container.scrollTo({
        top: Math.max(0, topInContainer),
        behavior: "smooth",
      });
    }

    const timer = setTimeout(() => {
      setActiveHighlight((cur) => (cur?.nonce === highlightTarget.nonce ? null : cur));
    }, 2200);
    return () => clearTimeout(timer);
  }, [highlightTarget, scale, visible?.slot.artifactId]);

  const triggerInverseSync = (
    slot: DocumentSlot,
    page: number,
    x: number,
    y: number,
    addComment: boolean,
  ) => {
    if (slot.key !== visible?.slot.key) return;
    if (slot.artifactId) onArtifactSynctexClick?.(slot.artifactId, page, x, y, addComment);
    onSynctexClick?.(page, x, y, addComment);
  };

  const jumpToPage = useCallback(
    (page: number) => {
      const clamped = Math.max(1, Math.min(Math.max(1, numPages), page));
      setCurrentPage(clamped);
      setPageInput(String(clamped));
      const el = getPageElement(visibleLayerRef.current, clamped);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    },
    [numPages],
  );

  const zoomIn = useCallback(() => {
    setFitMode("custom");
    setScale((s) => Math.min(Number((s + 0.2).toFixed(2)), 4.0));
  }, []);

  const zoomOut = useCallback(() => {
    setFitMode("custom");
    setScale((s) => Math.max(Number((s - 0.2).toFixed(2)), 0.25));
  }, []);

  useEffect(() => {
    onStateChange?.({ currentPage, numPages, fitMode, scale });
  }, [currentPage, numPages, fitMode, scale, onStateChange]);

  useEffect(() => {
    if (!controlRef) return;
    controlRef.current = {
      prevPage: () => jumpToPage(Math.max(1, currentPageRef.current - 1)),
      nextPage: () => jumpToPage(currentPageRef.current + 1),
      setFitWidth: () => setFitMode("width"),
      setFitPage: () => setFitMode("page"),
      zoomIn: () => {
        setFitMode("custom");
        setScale((s) => Math.min(Number((s + 0.2).toFixed(2)), 4.0));
      },
      zoomOut: () => {
        setFitMode("custom");
        setScale((s) => Math.max(Number((s - 0.2).toFixed(2)), 0.25));
      },
    };
    return () => {
      controlRef.current = null;
    };
  }, [controlRef, jumpToPage]);

  if (!incoming && !visible) {
    return (
      <div className="flex-1 flex items-center justify-center text-xs font-mono text-muted p-4">
        No PDF available
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {!hideToolbar && (
        <div className="flex items-center justify-between px-2 py-1 border-b border-border bg-surface-secondary shrink-0 gap-2">
          <div className="flex min-w-0 items-center gap-1.5 whitespace-nowrap text-[11px] font-mono text-muted">
            {numPages > 0 ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const parsed = Number.parseInt(pageInput, 10);
                  if (Number.isFinite(parsed)) {
                    jumpToPage(parsed);
                  } else {
                    setPageInput(String(currentPage));
                  }
                }}
                className="flex shrink-0 items-center gap-1"
              >
                <input
                  type="text"
                  inputMode="numeric"
                  value={pageInput}
                  onChange={(e) => setPageInput(e.target.value)}
                  aria-label="Current PDF page"
                  className="w-8 px-1 py-0.5 text-center border border-border bg-background text-foreground text-[11px] font-mono focus:outline-none focus:border-foreground"
                />
                <span>/ {numPages}</span>
              </form>
            ) : (
              <span>Loading...</span>
            )}
            {!compactToolbar && onSynctexClick && (
              <span className="hidden min-w-0 truncate lg:inline text-[10px] text-muted border-l border-border pl-2">
                Double-click or Cmd/Ctrl+Click to jump to source
              </span>
            )}
          </div>

          <details
            ref={fitOptionsRef}
            className="relative shrink-0"
            onBlur={(event) => {
              if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
                event.currentTarget.open = false;
              }
            }}
          >
            <summary className="cursor-pointer flex h-7 items-center whitespace-nowrap list-none rounded px-2 text-[12px] text-foreground hover:bg-subtle focus-visible:outline-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
              {fitMode === "width"
                ? "Fit width"
                : fitMode === "page"
                  ? "Fit page"
                  : `${Math.round(scale * 100)}%`}
            </summary>
            <div className="absolute right-0 top-full z-50 flex flex-col gap-1 rounded-lg border border-border bg-panel p-1.5 shadow-[var(--shadow-2)]">
              <div className="flex gap-1 whitespace-nowrap">
                {(["width", "page"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={fitMode === mode}
                    className={`btn btn-sm ${fitMode === mode ? "btn-secondary" : "btn-ghost"}`}
                    onClick={() => {
                      setFitMode(mode);
                      computeFitScale(mode);
                      const options = fitOptionsRef.current;
                      if (options) {
                        options.open = false;
                        options.querySelector("summary")?.focus();
                      }
                    }}
                  >
                    {mode === "width" ? "Fit width" : "Fit page"}
                  </button>
                ))}
              </div>
              <div className="flex items-center justify-between gap-1 border-t border-border pt-1">
                <button
                  type="button"
                  onClick={zoomOut}
                  className="btn btn-ghost btn-sm"
                  title="Zoom out"
                  aria-label="Zoom out"
                >
                  <MagnifyingGlassMinus className="size-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFitMode("custom");
                    setScale(1.0);
                  }}
                  className="btn btn-ghost btn-sm font-mono tabular-nums"
                  title="Reset zoom to 100%"
                >
                  {Math.round(scale * 100)}%
                </button>
                <button
                  type="button"
                  onClick={zoomIn}
                  className="btn btn-ghost btn-sm"
                  title="Zoom in"
                  aria-label="Zoom in"
                >
                  <MagnifyingGlassPlus className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          </details>
        </div>
      )}

      <div
        ref={containerRef}
        onScroll={staging ? updateStagedViewport : undefined}
        className="relative flex-1 overflow-auto bg-surface-tertiary/40 p-4 [overflow-anchor:none]"
      >
        {!visible && failedSlot === incoming?.key && (
          <div className="flex items-center justify-center h-32 text-xs text-error">
            Couldn’t open the PDF. Compile again.
          </div>
        )}
        {!visible && staging && (
          <div className="flex items-center justify-center h-32 text-xs text-muted">
            Rendering PDF…
          </div>
        )}
        {[visible?.slot, staging].map((slot) =>
          slot ? (
            <PdfLayer
              key={slot.key}
              slot={slot}
              commentMode={commentMode}
              active={slot.key === visible?.slot.key}
              scale={scale}
              targetPage={currentPage}
              stagedNeighbors={stagedViewport}
              viewportHeight={stagedViewport.height}
              activeLayerRef={visibleLayerRef}
              highlight={activeHighlight}
              commentMarkers={commentMarkers}
              onCommentMarkerClick={onCommentMarkerClick}
              onReady={activate}
              onError={handleLoadError}
              onClick={triggerInverseSync}
            />
          ) : null,
        )}
      </div>
    </div>
  );
});
