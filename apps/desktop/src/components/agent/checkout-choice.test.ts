import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CheckoutChip } from "./checkout-choice";

describe("checkout chip", () => {
  it("shows the main project by default", () => {
    expect(renderToStaticMarkup(createElement(CheckoutChip))).toContain(">Main project<");
  });

  it("shows the separate copy for isolated work", () => {
    expect(renderToStaticMarkup(createElement(CheckoutChip, { separate: true }))).toContain(
      ">Separate copy<",
    );
  });
});
