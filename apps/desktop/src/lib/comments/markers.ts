import type { ReviewComment } from "./index";

export interface CommentMarker {
  id: string;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  pdfPath: string;
  excerpt?: string;
}

export function markerFromSync(
  comment: ReviewComment,
  pdfPath: string,
  result: { page: number; h: number; v: number; width: number; height: number },
): CommentMarker | null {
  if (
    comment.status === "resolved" ||
    !Number.isInteger(result.page) ||
    result.page < 1 ||
    ![result.h, result.v, result.width, result.height].every(Number.isFinite)
  )
    return null;
  return {
    id: comment.id,
    pdfPath,
    page: result.page,
    x: result.h,
    y: result.v,
    width: result.width,
    height: result.height,
  };
}

export function markerPosition(
  marker: CommentMarker,
  unrotated: { convertToPdfPoint: (x: number, y: number) => number[] },
  viewport: { convertToViewportPoint: (x: number, y: number) => number[] },
): { left: number; top: number } | null {
  const [x, y] = unrotated.convertToPdfPoint(marker.x, marker.y - marker.height / 2);
  if (x === undefined || y === undefined) return null;
  const [left, top] = viewport.convertToViewportPoint(x, y);
  return left !== undefined && top !== undefined && Number.isFinite(left) && Number.isFinite(top)
    ? { left, top }
    : null;
}
