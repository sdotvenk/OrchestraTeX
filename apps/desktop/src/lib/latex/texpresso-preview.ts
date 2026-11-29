export interface TexpressoStatus {
  available: boolean;
  synctexPrecision?: boolean;
  version: string | null;
  reason: string | null;
}

export interface TexpressoPage {
  generation: number;
  frameId: string;
  page: number;
  revision: number;
  bounds: TexpressoBounds;
  dataUrl: string;
}

export interface TexpressoStateEvent {
  generation: number;
  status: "disabled" | "updating" | "alive" | "dead" | "restarting" | "fallback";
  stale: boolean;
  reason: string | null;
}

export interface TexpressoPreview {
  generation: number;
  page: TexpressoPage | null;
  state: TexpressoStateEvent | null;
}

export const emptyTexpressoPreview: TexpressoPreview = { generation: 0, page: null, state: null };

export function updateTexpressoPreview(
  current: TexpressoPreview,
  event:
    | { type: "request"; generation: number }
    | { type: "page"; page: TexpressoPage }
    | { type: "state"; state: TexpressoStateEvent },
): TexpressoPreview {
  const generation =
    event.type === "page"
      ? event.page.generation
      : event.type === "state"
        ? event.state.generation
        : event.generation;
  if (generation < current.generation) return current;
  const base = generation > current.generation ? { generation, page: null, state: null } : current;
  if (event.type === "request") return { generation, page: null, state: null };
  if (event.type === "page") return { ...base, page: event.page };
  return { ...base, state: event.state };
}

export function texpressoImageMode(
  enabled: boolean,
  available: boolean,
  preview: TexpressoPreview,
): boolean {
  return (
    enabled &&
    available &&
    preview.state?.status === "alive" &&
    !preview.state.stale &&
    preview.page?.generation === preview.generation
  );
}

type TexpressoBounds = readonly [number, number, number, number];

export interface TexpressoForwardPosition {
  page: number;
  revision: number;
  x: number;
  y: number;
}

export interface TexpressoHighlight extends TexpressoForwardPosition {
  generation: number;
  nonce: number;
}

export type TexpressoQuery =
  | { direction: "inverse"; x: number; y: number }
  | { direction: "forward"; file: string; line: number };

export function mapTexpressoPoint(
  x: number,
  y: number,
  from: TexpressoBounds,
  to: TexpressoBounds,
): { x: number; y: number } | null {
  if (![x, y, ...from, ...to].every(Number.isFinite)) return null;
  const [left, top, right, bottom] = from;
  const [x0, y0, x1, y1] = to;
  if (right <= left || bottom <= top || x1 <= x0 || y1 <= y0) return null;
  if (x < left || x > right || y < top || y > bottom) return null;
  return {
    x: x0 + ((x - left) / (right - left)) * (x1 - x0),
    y: y0 + ((y - top) / (bottom - top)) * (y1 - y0),
  };
}
