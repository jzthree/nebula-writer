import { describe, expect, it } from "vitest";
import { editedParagraphs } from "../src/editedParagraph";
import { bodyParagraphPreview } from "../src/word/paragraphPreview";
import { indexParagraphs, type WordDocumentSnapshot } from "../src/word/wordContext";

function snapshot(texts: string[]): WordDocumentSnapshot {
  const bodyText = texts.join("\n");
  return {
    documentName: "Aims.docx",
    bodyText,
    paragraphs: indexParagraphs(bodyText, texts.map((text) => ({ text, style: "Normal" }))),
    changeTrackingMode: null,
    capturedAt: new Date().toISOString()
  };
}

const text = (paragraphs: ReturnType<typeof editedParagraphs>) => paragraphs.map((pieces) => pieces.map((piece) => (piece.changed && !piece.text ? "|" : piece.text)).join(""));

describe("a change's paragraph as it would read after Apply", () => {
  it("puts the replacement between the paragraph's text before and after the passage, marked", () => {
    expect(editedParagraphs({ before: "The study will ", after: " participants." }, "recruit")).toEqual([[
      { text: "The study will ", changed: false },
      { text: "recruit", changed: true },
      { text: " participants.", changed: false }
    ]]);
  });

  it("drops a replacement's own edge spaces where the document has one, as Apply does", () => {
    expect(text(editedParagraphs({ before: "A ", after: " holds." }, " new claim "))).toEqual(["A new claim holds."]);
    expect(text(editedParagraphs({ before: "", after: " is shown." }, " This"))).toEqual(["This is shown."]);
    expect(text(editedParagraphs({ before: "the ", after: "" }, "end. "))).toEqual(["the end."]);
  });

  it("shows a deletion where it was, with the spaces Apply leaves around it", () => {
    expect(text(editedParagraphs({ before: "The big ", after: " dog." }, ""))).toEqual(["The big | dog."]);
    // " of the way" is found as "of the way": its space stays, before the full stop.
    expect(text(editedParagraphs({ before: "at every step ", after: "." }, ""))).toEqual(["at every step |."]);
  });

  it("splits a replacement that spans paragraphs into the paragraphs it makes", () => {
    expect(editedParagraphs({ before: "Intro: ", after: " ends." }, "one.\nTwo")).toEqual([
      [{ text: "Intro: ", changed: false }, { text: "one.", changed: true }],
      [{ text: "Two", changed: true }, { text: " ends.", changed: false }]
    ]);
    expect(text(editedParagraphs({ before: "Last line.", after: "" }, " Added.\nNew paragraph."))).toEqual(["Last line. Added.", "New paragraph."]);
  });
});

describe("a change's paragraph in the Word / Google Docs snapshot", () => {
  const change = { original: "enroll", kind: undefined, commentOnly: false, anchor: null };

  it("is the paragraph around the occurrence the card acts on", () => {
    const snap = snapshot(["Aim 1", "We will enroll adults. Then we enroll children.", "Aim 2"]);

    expect(bodyParagraphPreview(snap, change, { matchIndex: 0, matches: 2 }, null)).toEqual({ before: "We will ", after: " adults. Then we enroll children." });
    expect(bodyParagraphPreview(snap, change, { matchIndex: 1, matches: 2 }, null)).toEqual({ before: "We will enroll adults. Then we ", after: " children." });
  });

  it("runs from the first paragraph's start to the last one's end when the passage spans paragraphs", () => {
    const snap = snapshot(["Aim 1", "First line ends here.", "Second line starts here.", "Aim 2"]);

    expect(bodyParagraphPreview(snap, { ...change, original: "ends here.\nSecond line" }, { matchIndex: 0, matches: 1 }, null)).toEqual({ before: "First line ", after: " starts here." });
  });

  it("is found with the document's spacing when the passage's differs, and is absent once the passage is gone", () => {
    const snap = snapshot(["We will  enroll adults now."]);

    expect(bodyParagraphPreview(snap, { ...change, original: "will enroll adults" }, { matchIndex: 0, matches: 1 }, null)).toEqual({ before: "We ", after: " now." });
    expect(bodyParagraphPreview(snap, { ...change, original: "recruit" }, { matchIndex: 0, matches: 0 }, null)).toBeNull();
    expect(bodyParagraphPreview(snap, { ...change, commentOnly: true }, { matchIndex: 0, matches: 1 }, null)).toBeNull();
  });
});
