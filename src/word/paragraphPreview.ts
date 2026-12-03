import type { ParagraphPreview } from "../editedParagraph";
import { findMatches } from "../gdocs/docsPlan";
import type { AiSuggestion } from "../shared";
import { paragraphAtOffset, type WordDocumentSnapshot } from "./wordContext";
import { chooseMatchIndex } from "./wordHost";

/**
 * The paragraph(s) around a text change, from the snapshot as it reads now.
 * The occurrence is the card's (`matchIndex` of `matches` the host found)
 * when the snapshot holds as many, else the one the anchor or `preferredOffset`
 * points at. Null for a change with no passage of text (pictures, tables,
 * advisory notes) or one the snapshot no longer holds.
 */
export function bodyParagraphPreview(
  snapshot: WordDocumentSnapshot,
  suggestion: Pick<AiSuggestion, "original" | "kind" | "commentOnly" | "anchor">,
  card: { matchIndex: number; matches: number | null },
  preferredOffset: number | null
): ParagraphPreview | null {
  if (suggestion.commentOnly || suggestion.kind === "image" || suggestion.kind === "table") {
    return null;
  }
  const matches = findMatches(snapshot, suggestion.original);
  if (!matches.length) {
    return null;
  }
  const index = card.matches === matches.length && card.matchIndex < matches.length
    ? card.matchIndex
    : chooseMatchIndex(matches, preferredOffset, suggestion.anchor ?? null);
  const match = matches[index] ?? matches[0];
  const first = paragraphAtOffset(snapshot.paragraphs, match.from);
  const last = paragraphAtOffset(snapshot.paragraphs, Math.max(match.from, match.to - 1));
  if (!first || !last) {
    return null;
  }
  const body = snapshot.bodyText;
  return { before: body.slice(first.offset, match.from), after: body.slice(match.to, Math.max(match.to, last.offset + last.length)) };
}
