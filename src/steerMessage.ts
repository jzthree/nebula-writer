import type { AiRequestFocus, SelectionContext } from "./shared";

/** How much of a newly selected passage rides along with a steered message. */
const STEER_SELECTION_LIMIT = 4_000;

/**
 * The text of a message sent into a running turn. The turn was given the
 * selection the user had when they asked; a message typed later ("is this
 * accurate?") is usually about whatever they have selected NOW, so when that
 * differs it goes along with the words — otherwise "this" points at the old
 * passage.
 */
export function steerMessageBody(text: string, focus: AiRequestFocus | null, selectionNow: SelectionContext | null, selectionSent: SelectionContext | null): string {
  const body = focus ? `About ${focus.ref ? `${focus.ref} ` : ""}"${focus.title}": ${text}` : text;
  const passage = selectionNow?.text.trim() ? selectionNow : null;
  if (!passage || sameSelection(passage, selectionSent)) {
    return body;
  }
  const clipped = clipPassage(passage.text);
  return [
    body,
    "",
    `Since asking, the user has selected a different passage (characters ${(passage.from + 1).toLocaleString("en-US")}-${passage.to.toLocaleString("en-US")} of the document). This message is about it — "this" and "here" refer to it, not to the selection the request above was sent with:`,
    "<<<selection",
    clipped,
    ">>>"
  ].join("\n");
}

/** A short quote of a passage, for the conversation history. */
export function selectionExcerpt(selection: SelectionContext | null, limit = 140): string | null {
  const normalized = selection?.text.replace(/\s+/g, " ").trim() ?? "";
  if (!normalized) {
    return null;
  }
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit - 1).trimEnd()}…`;
}

function sameSelection(a: SelectionContext, b: SelectionContext | null): boolean {
  return Boolean(b && a.from === b.from && a.to === b.to && a.text === b.text);
}

function clipPassage(text: string): string {
  return text.length > STEER_SELECTION_LIMIT ? `${text.slice(0, STEER_SELECTION_LIMIT).trimEnd()}…` : text;
}

/**
 * A message held for after the running turn. It goes out with the passage
 * that was selected when it was written, not whatever is selected by the time
 * the turn ends (the author has often moved on, or clicked a card, which
 * selects that card's text).
 */
export interface HeldMessage {
  text: string;
  focus: AiRequestFocus | null;
  selection: SelectionContext | null;
}

/**
 * A further held message joins the one already waiting: they go out as one
 * turn, which carries one selection, the latest message's. An earlier message
 * written about a different passage keeps that passage in its words.
 */
export function joinHeldMessages<T extends HeldMessage>(earlier: T | null, next: T): T {
  if (!earlier) {
    return next;
  }
  const passage = earlier.selection?.text.trim() ? earlier.selection : null;
  const earlierText = passage && !sameSelection(passage, next.selection)
    ? [earlier.text, `(This part is about the passage the user had selected when writing it, characters ${(passage.from + 1).toLocaleString("en-US")}-${passage.to.toLocaleString("en-US")} of the document then:)`, "<<<selection", clipPassage(passage.text), ">>>"].join("\n")
    : earlier.text;
  return { ...next, text: `${earlierText}\n\n${next.text}`, focus: next.focus ?? earlier.focus };
}

/**
 * A passage selected before a held message went out, placed in the document
 * as it reads now (edits since may have moved it): where it was when it still
 * reads the same there, else its nearest occurrence, else as it was.
 */
export function anchorSelection(selection: SelectionContext | null, documentText: string): SelectionContext | null {
  if (!selection?.text) {
    return selection;
  }
  if (documentText.slice(selection.from, selection.to) === selection.text) {
    return selection;
  }
  let best = -1;
  for (let at = documentText.indexOf(selection.text); at >= 0; at = documentText.indexOf(selection.text, at + 1)) {
    if (best < 0 || Math.abs(at - selection.from) < Math.abs(best - selection.from)) {
      best = at;
    }
  }
  return best >= 0 ? { from: best, to: best + selection.text.length, text: selection.text } : selection;
}
