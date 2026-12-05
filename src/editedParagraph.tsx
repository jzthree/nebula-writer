import { useCallback, useEffect, useState } from "react";
import { renderMarked } from "./emphasisView";
import { splitSentences } from "./sentences";
import type { AiSuggestion } from "./shared";

/**
 * Whether a card offers its paragraph preview: only for a change that runs
 * past one sentence, before or after. A change within one sentence reads well
 * enough in the card itself.
 */
export function offersParagraphPreview(suggestion: Pick<AiSuggestion, "original" | "replacement" | "commentOnly" | "kind">): boolean {
  if (suggestion.commentOnly || suggestion.kind === "image" || suggestion.kind === "table") {
    return false;
  }
  return splitSentences(suggestion.original).length > 1 || splitSentences(suggestion.replacement).length > 1;
}

/**
 * The paragraph (or paragraphs) a change falls in, as the document reads
 * now: its text before the changed passage and after it. With the
 * replacement between them, it is the paragraph as Apply would leave it.
 */
export interface ParagraphPreview {
  before: string;
  after: string;
}

export interface EditedPiece {
  text: string;
  /** The replacement; an empty one marks where deleted text was. */
  changed: boolean;
}

/**
 * The paragraph(s) once the change is applied, as one list of pieces per
 * paragraph. The passage is found without its edge spaces, so those stay in
 * the document; a replacement's own edge spaces are dropped where the
 * document already has one, as Apply drops them. A deletion takes only the
 * passage, so the preview keeps whatever spaces Apply leaves around it.
 */
export function editedParagraphs(preview: ParagraphPreview, replacement: string): EditedPiece[][] {
  let text = replacement.trim() ? replacement : "";
  if (text && (!preview.before || /\s$/.test(preview.before))) {
    text = text.replace(/^[ \t\u00a0]+/, "");
  }
  if (text && (!preview.after || /^\s/.test(preview.after))) {
    text = text.replace(/[ \t\u00a0]+$/, "");
  }
  const pieces: EditedPiece[] = [{ text: preview.before, changed: false }, { text, changed: true }, { text: preview.after, changed: false }];
  const paragraphs: EditedPiece[][] = [[]];
  for (const piece of pieces) {
    if (!piece.text && !piece.changed) {
      continue;
    }
    piece.text.split("\n").forEach((part, index) => {
      if (index > 0) {
        paragraphs.push([]);
      }
      if (part || (piece.changed && !piece.text)) {
        paragraphs[paragraphs.length - 1].push({ text: part, changed: piece.changed });
      }
    });
  }
  return paragraphs.filter((paragraph) => paragraph.length);
}

/**
 * The paragraph as it would read after the change, the new words marked.
 * `replacement` may carry emphasis markers (markedSides), drawn as the card
 * draws them.
 */
export function EditedParagraph(props: { preview: ParagraphPreview; replacement: string; className?: string }) {
  const paragraphs = editedParagraphs(props.preview, props.replacement);
  return (
    <div className={`edited-paragraph${props.className ? ` ${props.className}` : ""}`} role="group" aria-label="The paragraph as it would read after this change">
      {paragraphs.map((pieces, index) => (
        <p key={index}>
          {pieces.map((piece, at) => (
            !piece.changed
              ? <span key={at}>{piece.text}</span>
              : piece.text
                ? <mark key={at} className="edited-paragraph-change">{renderMarked(piece.text)}</mark>
                : <span key={at} className="edited-paragraph-cut" role="img" aria-label="deleted text was here" title="The deleted text was here" />
          ))}
        </p>
      ))}
    </div>
  );
}

const PREVIEW_KEY = "nebula-writer:paragraph-preview";

/**
 * Whether cards show their change in its paragraph: one switch for every
 * card, remembered in this browser (for this session only where storage is
 * blocked).
 */
export function useParagraphPreviewSwitch(): [boolean, () => void] {
  const [shown, setShown] = useState(() => {
    try {
      return localStorage.getItem(PREVIEW_KEY) === "1";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(PREVIEW_KEY, shown ? "1" : "0");
    } catch {
      // Storage blocked: the switch still holds until the pane reloads.
    }
  }, [shown]);
  return [shown, useCallback(() => setShown((current) => !current), [])];
}
