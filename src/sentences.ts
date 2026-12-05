/**
 * Sentences of a passage, shared by the sidecar (sentence vetting) and the
 * panes (whether a change runs past one sentence).
 */

const ABBREVIATIONS = /\b(?:Fig|Figs|fig|figs|Dr|Mr|Ms|Mrs|Prof|vs|al|approx|Eq|Eqs|Ref|Refs|No|Nos|Suppl|Supp|ca|cf|etc|St|Jr|Sr)\./g;

/** Sentences of a passage, keeping abbreviations, decimals and initials inside their sentence. */
export function splitSentences(text: string): string[] {
  const guarded = text
    .replace(ABBREVIATIONS, (match) => match.replace(/\./g, "\u0000"))
    .replace(/\b(?:e\.g|i\.e|et al)\./gi, (match) => match.replace(/\./g, "\u0000"))
    .replace(/(\d)\.(\d)/g, "$1\u0000$2")
    .replace(/\b([A-Z])\.(?=\s?[A-Z])/g, "$1\u0000");
  const parts = guarded.match(/[^.!?\n]+(?:[.!?]+["')\]”’]*|$)|\n+/g) ?? [];
  return parts
    .map((part) => part.replace(/\u0000/g, ".").trim())
    .filter((part) => /[A-Za-z0-9]/.test(part));
}
