// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildCliPrompt } from "../server/ai";
import { createAgentRun, deleteAgentRun, readAgentRunDocument, searchAgentRunDocument } from "../server/agent-run";
import { validateSuggestionCandidate } from "../server/suggestion-validation";
import { buildBatchPlan, parseDocument, type ApiDocument } from "../src/chrome/docsApi";
import { parseEmphasis, renderEmphasis, resolveSuggestedEdits, SUGGESTED_EDIT_NOTATION_NOTE } from "../src/emphasis";
import { renderMarked } from "../src/emphasisView";
import type { AiRequest } from "../src/shared";

/**
 * A Google Doc with one pending suggestion (Suggesting mode): ", where e"
 * suggested for deletion and ". E" suggested in its place. documents.get with
 * suggestions inline (an editor's default) returns both, each run carrying the
 * suggestion's id.
 */
function suggestedDoc(): ApiDocument {
  return {
    documentId: "doc-s",
    title: "Grant",
    revisionId: "rev-s",
    body: {
      content: [
        { startIndex: 0, endIndex: 1, sectionBreak: {} },
        {
          startIndex: 1,
          endIndex: 74,
          paragraph: {
            paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
            elements: [
              { startIndex: 1, endIndex: 32, textRun: { content: "To capture a specific mechanism", textStyle: {} } },
              { startIndex: 32, endIndex: 41, textRun: { content: ", where e", textStyle: {}, suggestedDeletionIds: ["suggest.abc"] } },
              { startIndex: 41, endIndex: 44, textRun: { content: ". E", textStyle: {}, suggestedInsertionIds: ["suggest.abc"] } },
              { startIndex: 44, endIndex: 63, textRun: { content: "ach module captures", textStyle: {} } },
              { startIndex: 63, endIndex: 64, textRun: { content: " ", textStyle: {} } },
              { startIndex: 64, endIndex: 67, textRun: { content: "one", textStyle: { bold: true } } },
              { startIndex: 67, endIndex: 74, textRun: { content: " layer\n", textStyle: {} } }
            ]
          }
        }
      ]
    }
  };
}

const INLINE = "To capture a specific mechanism, where e. Each module captures one layer";
const MARKED = "To capture a specific mechanism{--, where e--}{++. E++}ach module captures **one** layer";

describe("Google Docs suggestions reach the agent marked", () => {
  it("reads a suggestion's runs as marked text, in the document's inline text", () => {
    const parsed = parseDocument(suggestedDoc());
    const paragraph = parsed.payload.paragraphs[0];
    expect(paragraph.text).toBe(INLINE);
    expect(paragraph.emphasis).toEqual([
      { start: 31, end: 40, suggestedDeletion: true },
      { start: 40, end: 43, suggestedInsertion: true },
      { start: 63, end: 66, bold: true }
    ]);
    // What the agent reads.
    expect(renderEmphasis(paragraph.text, paragraph.emphasis)).toBe(MARKED);
  });

  it("parses the markers back to the same text and marks, and keeps a suggestion's own spaces inside it", () => {
    expect(parseEmphasis(MARKED)).toEqual({
      text: INLINE,
      spans: [{ start: 31, end: 40, suggestedDeletion: true }, { start: 40, end: 43, suggestedInsertion: true }, { start: 63, end: 66, bold: true }]
    });
    // A suggested deletion of " stale" removes its space too; two suggestions a plain space apart stay two.
    const text = "Keep stale words: alpha beta.";
    const spans = [{ start: 4, end: 10, suggestedDeletion: true }, { start: 18, end: 23, suggestedInsertion: true }, { start: 24, end: 28, suggestedInsertion: true }];
    const marked = renderEmphasis(text, spans);
    expect(marked).toBe("Keep{-- stale--} words: {++alpha++} {++beta++}.");
    expect(parseEmphasis(marked)).toEqual({ text, spans });
    // Bold inside a suggestion nests in it.
    expect(renderEmphasis("a bold word", [{ start: 2, end: 11, suggestedInsertion: true }, { start: 2, end: 6, bold: true }])).toBe("a {++**bold**++}{++ word++}");
    // Stray braces and dashes in prose stay prose.
    expect(parseEmphasis("x--} and {++ alone")).toEqual({ text: "x--} and {++ alone", spans: [] });
  });

  it("reads a replacement written with the markers as the text once those suggestions are accepted", () => {
    expect(resolveSuggestedEdits(parseEmphasis("mechanism{--, where e--}{++. E++}ach **module**"))).toEqual({
      text: "mechanism. Each module",
      spans: [{ start: 16, end: 22, bold: true }]
    });
  });
});

describe("the agent quotes and edits around a suggestion", () => {
  const documentEmphasis = parseDocument(suggestedDoc()).payload.paragraphs[0].emphasis;
  const request = (overrides: Partial<AiRequest> = {}): AiRequest => ({
    provider: "claude", instruction: "Tighten", mode: "global", documentHtml: "", documentText: INLINE,
    selection: null, documentEmphasis, ...overrides
  });

  it("shows the agent the marks, says what they are, and only when the document has some", () => {
    const prompt = buildCliPrompt(request());
    expect(prompt).toContain("mechanism{--, where e--}{++. E++}ach module captures **one** layer");
    expect(prompt).toContain(SUGGESTED_EDIT_NOTATION_NOTE);
    expect(buildCliPrompt(request({ documentEmphasis: [] }))).not.toContain(SUGGESTED_EDIT_NOTATION_NOTE);
    const run = createAgentRun(request());
    try {
      expect(readAgentRunDocument(run).text).toBe(MARKED);
      expect(searchAgentRunDocument(run, "mechanism{--, where e--}{++. E++}ach").matches[0]).toMatchObject({ offset: 22 });
    } finally {
      deleteAgentRun(run.id);
    }
  });

  it("matches a quote that copies the marks, and stages the replacement as the passage should read", () => {
    const verdict = validateSuggestionCandidate(
      { title: "Split", original: "mechanism{--, where e--}{++. E++}ach module captures", replacement: "mechanism{--, where e--}{++. E++}ach module now captures", rationale: "r" },
      request()
    );
    expect(verdict.ok).toBe(true);
    if (verdict.ok) {
      expect(verdict.suggestion.original).toBe("mechanism, where e. Each module captures");
      expect(verdict.suggestion.replacement).toBe("mechanism. Each module now captures");
      // The marks are the document's state, not formatting the agent asked for: emphasis stays implicit.
      expect(verdict.suggestion.emphasis).toBeUndefined();
    }
  });

  it("applies over a suggestion with the inline indices, and never as formatting", () => {
    const parsed = parseDocument(suggestedDoc());
    const plan = buildBatchPlan(parsed, [{
      id: "c1", paragraphIndex: 0, start: 22, endParagraphIndex: 0, end: 62, expected: "mechanism, where e. Each module captures",
      text: "mechanism. Each module now captures", emphasis: [{ start: 0, end: 9, suggestedInsertion: true }], highlight: false
    }]);
    expect(plan.rejected).toEqual([]);
    expect(plan.requests[0]).toEqual({ deleteContentRange: { range: { startIndex: 23, endIndex: 63 } } });
    expect(plan.requests[1]).toEqual({ insertText: { location: { index: 23 }, text: "mechanism. Each module now captures" } });
    expect(JSON.stringify(plan.requests)).not.toMatch(/suggest/i);
  });
});

describe("a card shows a suggestion as Docs does", () => {
  it("renders suggested text as ins and del", () => {
    expect(renderToStaticMarkup(<>{renderMarked("specific{--, where e--}{++. E++}ach")}</>)).toBe(
      "<span>specific</span>"
      + "<span><del class=\"doc-suggested-deletion\" title=\"Suggested for deletion in the document, not yet accepted\">, where e</del></span>"
      + "<span><ins class=\"doc-suggested-insertion\" title=\"Suggested in the document, not yet accepted\">. E</ins></span>"
      + "<span>ach</span>"
    );
  });
});
