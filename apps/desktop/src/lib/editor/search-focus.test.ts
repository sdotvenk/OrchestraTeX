import { expect, it } from "vitest";
import { shouldFocusSearch } from "./search-focus";

it("focuses only for a new request after remount", () => {
  expect(shouldFocusSearch(3, 3)).toBe(false);
  expect(shouldFocusSearch(3, 4)).toBe(true);
});
