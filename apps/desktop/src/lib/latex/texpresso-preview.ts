export interface TexpressoStatus {
  available: boolean;
  version: string | null;
  reason: string | null;
}

export interface TexpressoPage {
  generation: number;
  page: number;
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
