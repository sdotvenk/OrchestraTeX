import { describe, expect, it } from "vitest";
import type { ReviewComment } from "./index";
import { markerFromSync, markerPosition } from "./markers";

describe("PDF comment markers", () => {
  it("maps valid SyncTeX boxes and transforms their positions", () => {
    const comment = { id: "a", status: "open" } as ReviewComment;
    const box = { page: 2, h: 10, v: 30, width: 40, height: 8 };
    const marker = markerFromSync(comment, "paper.pdf", box);
    expect(marker).toEqual({
      id: "a",
      pdfPath: "paper.pdf",
      page: 2,
      x: 10,
      y: 30,
      width: 40,
      height: 8,
    });
    if (!marker) throw new Error("missing marker");
    expect(
      markerPosition(
        marker,
        { convertToPdfPoint: (x, y) => [x, 100 - y] },
        { convertToViewportPoint: (x, y) => [x * 2, y * 2] },
      ),
    ).toEqual({ left: 20, top: 148 });
    expect(markerFromSync({ ...comment, status: "resolved" }, "paper.pdf", box)).toBeNull();
    expect(markerFromSync(comment, "paper.pdf", { ...box, page: 0 })).toBeNull();
  });
});
