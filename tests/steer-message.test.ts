// @vitest-environment node
import { describe, expect, it } from "vitest";
import { anchorSelection, joinHeldMessages, selectionExcerpt, steerMessageBody } from "../src/steerMessage";

const SENT = { from: 0, to: 10, text: "First bit." };
const NOW = { from: 40, to: 66, text: "The passage selected later" };

describe("steered messages", () => {
  it("carry the passage selected since the request went out", () => {
    const body = steerMessageBody("is this accurate?", null, NOW, SENT);
    expect(body).toContain("is this accurate?\n\nSince asking, the user has selected a different passage (characters 41-66 of the document)");
    expect(body).toContain("<<<selection\nThe passage selected later\n>>>");
    expect(steerMessageBody("is this accurate?", null, NOW, null)).toContain("<<<selection");
  });

  it("are just the words when the selection is the one the request was sent with, or there is none", () => {
    expect(steerMessageBody("also keep it short", null, { ...SENT }, SENT)).toBe("also keep it short");
    expect(steerMessageBody("also keep it short", null, null, SENT)).toBe("also keep it short");
    expect(steerMessageBody("shorter", { ref: "S2", title: "Trim" } as never, null, null)).toBe('About S2 "Trim": shorter');
  });

  it("quote a selection briefly for the history", () => {
    expect(selectionExcerpt({ from: 0, to: 9, text: " two\n words " })).toBe("two words");
    expect(selectionExcerpt({ from: 0, to: 300, text: "x".repeat(300) })).toHaveLength(140);
    expect(selectionExcerpt(null)).toBeNull();
  });

  it("held for later, keep the passage each was written about", () => {
    const first = { text: "shorten this", focus: null, selection: SENT };
    expect(joinHeldMessages(null, first)).toBe(first);
    // Same passage: the turn carries it as its selection, the words stay as typed.
    expect(joinHeldMessages(first, { text: "and keep the citation", focus: null, selection: { ...SENT } })).toEqual({ text: "shorten this\n\nand keep the citation", focus: null, selection: SENT });
    // Another passage: the turn carries the latest; the earlier message keeps its own in its words.
    const joined = joinHeldMessages(first, { text: "is this accurate?", focus: null, selection: NOW });
    expect(joined.selection).toBe(NOW);
    expect(joined.text).toBe("shorten this\n(This part is about the passage the user had selected when writing it, characters 1-10 of the document then:)\n<<<selection\nFirst bit.\n>>>\n\nis this accurate?");
  });

  it("find their passage in the document as it reads when they go out", () => {
    const passage = { from: 4, to: 9, text: "quick" };
    expect(anchorSelection(passage, "The quick fox")).toBe(passage);
    expect(anchorSelection(passage, "Now the quick fox, the quick hare")).toEqual({ from: 8, to: 13, text: "quick" });
    expect(anchorSelection(passage, "A slow fox")).toBe(passage);
    expect(anchorSelection(null, "text")).toBeNull();
  });
});
