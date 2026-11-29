import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { contrastRatio, inkOnHighlight, readableDocumentColor, renderMarked } from "../src/emphasisView";

const rgb = (hex: string): [number, number, number] => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)) as [number, number, number];
const DARK_SURFACE: [number, number, number] = [34, 38, 44];
const WHITE: [number, number, number] = [255, 255, 255];

describe("a document's colours in the pane", () => {
  it("shows Google Docs' near-black text near-white on the dark pane, and as it is on the light one", () => {
    const dark = readableDocumentColor("#121212", "dark");
    expect(contrastRatio(rgb(dark), DARK_SURFACE)).toBeGreaterThan(10);
    expect(readableDocumentColor("#121212", "light")).toBe("#121212");
  });

  it("keeps a colour's hue while making it readable on either surface", () => {
    const red = rgb(readableDocumentColor("#cc0000", "dark"));
    expect(contrastRatio(red, DARK_SURFACE)).toBeGreaterThanOrEqual(4.5);
    expect(red[0]).toBeGreaterThan(red[1] + 60);
    expect(readableDocumentColor("#cc0000", "light")).toBe("#cc0000");
    const blue = rgb(readableDocumentColor("#0000ff", "dark"));
    expect(contrastRatio(blue, DARK_SURFACE)).toBeGreaterThanOrEqual(4.5);
    expect(blue[2]).toBeGreaterThan(blue[0] + 60);
    const yellow = rgb(readableDocumentColor("#ffff00", "light"));
    expect(contrastRatio(yellow, WHITE)).toBeGreaterThanOrEqual(4.5);
    expect(yellow[0]).toBeGreaterThan(yellow[2] + 60);
  });

  it("writes on a highlight in whichever ink reads on it", () => {
    expect(inkOnHighlight("#ffff00")).toBe("#111111");
    expect(inkOnHighlight("#000080")).toBe("#ffffff");
  });

  it("renders a coloured run with both theme variants for the stylesheet to pick from", () => {
    const { container } = render(<p>{renderMarked("plain {color=#121212}document black{/color} text")}</p>);
    const span = container.querySelector("span.doc-color") as HTMLElement;
    expect(span.textContent).toBe("document black");
    expect(span.style.getPropertyValue("--doc-color-light")).toBe("#121212");
    expect(contrastRatio(rgb(span.style.getPropertyValue("--doc-color-dark")), DARK_SURFACE)).toBeGreaterThan(10);
    expect(span.style.color).toBe("");
  });
});
