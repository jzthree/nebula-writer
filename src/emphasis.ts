/**
 * Inline emphasis — bold, italic, underline, highlight — as the AI reads and
 * writes it. The document text that reaches a model stays plain (every
 * anchor, offset, and search in Writer is computed on plain text); on top of
 * it ride emphasis spans, and the text is rendered for the model with
 * lightweight markers:
 *
 *   **bold**   *italic*   __underline__   ==highlight==
 *
 * The model quotes originals and writes replacements with the same markers,
 * and `parseEmphasis` turns them back into plain text plus spans that the
 * hosts (Word, the web editor, the DOCX export) apply as real formatting.
 *
 * Pending suggested edits a document holds (Google Docs' Suggesting mode)
 * ride along the same way, so the model can tell them from accepted text:
 *
 *   {++suggested insertion++}   {--suggested deletion--}
 *
 * Both are in the document's text (it reads them inline, as Docs does), so a
 * quote that spans one matches with them; they are the document's state, not
 * formatting, and no host applies them (see `resolveSuggestedEdits`).
 */

import { wordDiffSegments } from "./wordDiff";

export type EmphasisKind = "bold" | "italic" | "underline" | "strike" | "superscript" | "subscript" | "highlight" | SuggestedEditKind;
/** A pending suggested edit in the document: text it would add, or text it would remove. */
export type SuggestedEditKind = "suggestedInsertion" | "suggestedDeletion";
/** Formatting that carries a value (a #RRGGBB colour) rather than being on or off. */
export type EmphasisValueKey = "color" | "highlightColor";

export interface EmphasisFormat {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  superscript?: boolean;
  subscript?: boolean;
  /** Any highlight; `highlightColor` says which when it is not the default yellow. */
  highlight?: boolean;
  /** #RRGGBB of the highlight (background) when known and not yellow. */
  highlightColor?: string;
  /** #RRGGBB text colour when it is not the automatic/black default. */
  color?: string;
  /** Text a pending suggestion would add: in the document, not yet accepted. */
  suggestedInsertion?: boolean;
  /** Text a pending suggestion would remove: still in the document. */
  suggestedDeletion?: boolean;
}

/** A run of text with uniform emphasis; offsets are character offsets in the plain text. */
export interface EmphasisSpan extends EmphasisFormat {
  start: number;
  end: number;
}

/** Emphasis on both sides of a suggestion: what the original carries, what the replacement asks for. */
export interface SuggestionEmphasis {
  original: EmphasisSpan[];
  replacement: EmphasisSpan[];
}

export const EMPHASIS_KINDS: EmphasisKind[] = ["bold", "italic", "underline", "strike", "superscript", "subscript", "highlight", "suggestedInsertion", "suggestedDeletion"];
export const SUGGESTED_EDIT_KINDS: SuggestedEditKind[] = ["suggestedInsertion", "suggestedDeletion"];
export const EMPHASIS_VALUE_KEYS: EmphasisValueKey[] = ["color", "highlightColor"];

/** Markers for the on/off kinds written inline (superscript and subscript use tags). */
export const EMPHASIS_MARKERS: Partial<Record<EmphasisKind, string>> = {
  bold: "**",
  italic: "*",
  underline: "__",
  strike: "~~",
  highlight: "=="
};

export const DEFAULT_HIGHLIGHT_COLOR = "#FFFF00";

/** One line for prompts and tool descriptions: how emphasis appears and how to write it. */
export const EMPHASIS_NOTATION_NOTE =
  "Inline formatting in the text is shown with markers: **bold**, *italic*, __underline__, ~~strikethrough~~, ==highlight==, "
  + "{color=#C00000}coloured text{/color}, {bg=#00FFFF}text on a coloured highlight{/bg}, x{sup}2{/sup} superscript and H{sub}2{/sub}O subscript. "
  + "Quote original text with the markers exactly as shown, and use the same markers in replacements to keep, add, or remove formatting "
  + "(a replacement without markers where the original had them removes the formatting).";

/** For prompts, only when the document holds pending suggested edits. */
export const SUGGESTED_EDIT_NOTATION_NOTE =
  "The document holds pending suggested edits (Google Docs suggestions nobody has accepted or rejected yet), shown as {++suggested insertion++} and {--suggested deletion--}: "
  + "both are in the document's text, so a quote that spans one copies it with its markers exactly as shown. "
  + "Writer cannot create, accept or reject a suggestion: a change over one replaces it, so write the replacement as the passage should finally read, without these markers.";

const HEX_COLOR = /^#[0-9A-F]{6}$/;

/** A colour as #RRGGBB (upper case), from #RGB/#RRGGBB/RRGGBB or a common name; null when it is not one. */
export function normalizeColor(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const raw = value.trim();
  const named = NAMED_COLORS[raw.toLowerCase().replace(/[\s_-]/g, "")];
  if (named) {
    return named;
  }
  const hex = raw.replace(/^#/, "").toUpperCase();
  if (/^[0-9A-F]{3}$/.test(hex)) {
    return `#${hex.split("").map((digit) => digit + digit).join("")}`;
  }
  return /^[0-9A-F]{6}$/.test(hex) ? `#${hex}` : null;
}

/** Word's highlight palette and the CSS basics, by name. */
const NAMED_COLORS: Record<string, string> = {
  yellow: "#FFFF00", brightgreen: "#00FF00", green: "#00FF00", turquoise: "#00FFFF", cyan: "#00FFFF", pink: "#FF00FF", magenta: "#FF00FF",
  blue: "#0000FF", red: "#FF0000", darkblue: "#000080", navy: "#000080", teal: "#008080", darkgreen: "#008000", violet: "#800080", purple: "#800080",
  darkred: "#800000", maroon: "#800000", darkyellow: "#808000", olive: "#808000", gray50: "#808080", darkgray: "#808080", gray: "#808080",
  gray25: "#C0C0C0", lightgray: "#C0C0C0", silver: "#C0C0C0", black: "#000000", white: "#FFFFFF", orange: "#FFA500"
};

export function isEmphasisSpan(value: unknown): value is EmphasisSpan {
  if (!value || typeof value !== "object") {
    return false;
  }
  const span = value as Partial<EmphasisSpan>;
  return Number.isInteger(span.start) && Number.isInteger(span.end) && (span.start as number) >= 0 && (span.end as number) >= (span.start as number)
    && EMPHASIS_KINDS.every((kind) => span[kind] === undefined || typeof span[kind] === "boolean")
    && EMPHASIS_VALUE_KEYS.every((key) => span[key] === undefined || (typeof span[key] === "string" && HEX_COLOR.test(span[key] as string)));
}

export function isEmphasisSpanList(value: unknown): value is EmphasisSpan[] {
  return Array.isArray(value) && value.every(isEmphasisSpan);
}

export function isSuggestionEmphasis(value: unknown): value is SuggestionEmphasis {
  if (!value || typeof value !== "object") {
    return false;
  }
  const emphasis = value as Partial<SuggestionEmphasis>;
  return isEmphasisSpanList(emphasis.original) && isEmphasisSpanList(emphasis.replacement);
}

export function formatOf(span: EmphasisFormat | null | undefined): EmphasisFormat {
  const format: EmphasisFormat = {};
  for (const kind of EMPHASIS_KINDS) {
    if (span?.[kind]) {
      format[kind] = true;
    }
  }
  const color = normalizeColor(span?.color);
  if (color) {
    format.color = color;
  }
  const highlightColor = normalizeColor(span?.highlightColor);
  if (highlightColor && (span?.highlight || span?.highlightColor)) {
    format.highlight = true;
    if (highlightColor !== DEFAULT_HIGHLIGHT_COLOR) {
      format.highlightColor = highlightColor;
    }
  }
  return format;
}

export function hasEmphasis(format: EmphasisFormat | null | undefined): boolean {
  return EMPHASIS_KINDS.some((kind) => Boolean(format?.[kind])) || EMPHASIS_VALUE_KEYS.some((key) => Boolean(normalizeColor(format?.[key])));
}

/** Whether any span marks a pending suggested edit. */
export function hasSuggestedEdits(spans: EmphasisFormat[] | null | undefined): boolean {
  return (spans ?? []).some((span) => SUGGESTED_EDIT_KINDS.some((kind) => span[kind]));
}

/** The formatting proper: the format less its suggested-edit kinds (which no host applies). */
export function withoutSuggestedEdits(format: EmphasisFormat | null | undefined): EmphasisFormat {
  const clean = formatOf(format);
  for (const kind of SUGGESTED_EDIT_KINDS) {
    delete clean[kind];
  }
  return clean;
}

/** Only the suggested-edit kinds of a format. */
function suggestedEditsOf(format: EmphasisFormat | null | undefined): EmphasisFormat {
  const edits: EmphasisFormat = {};
  for (const kind of SUGGESTED_EDIT_KINDS) {
    if (format?.[kind]) {
      edits[kind] = true;
    }
  }
  return edits;
}

/**
 * Text the model wrote with suggested-edit markers, as it reads once those
 * suggestions are accepted: suggested deletions dropped, suggested insertions
 * kept as plain text, the rest of the emphasis moved to match. A replacement
 * cannot leave a suggestion pending (no host can create one), so this is the
 * only reading of markers in a replacement.
 */
export function resolveSuggestedEdits(parsed: { text: string; spans: EmphasisSpan[] }): { text: string; spans: EmphasisSpan[] } {
  if (!hasSuggestedEdits(parsed.spans)) {
    return parsed;
  }
  const spans = normalizeEmphasis(parsed.spans);
  const cuts = spans.filter((span) => span.suggestedDeletion);
  const shift = (offset: number) => cuts.reduce((sum, cut) => sum + Math.max(0, Math.min(cut.end, offset) - cut.start), 0);
  let text = "";
  let cursor = 0;
  for (const cut of cuts) {
    text += parsed.text.slice(cursor, cut.start);
    cursor = cut.end;
  }
  text += parsed.text.slice(cursor);
  const kept = spans
    .filter((span) => !span.suggestedDeletion)
    .map((span) => ({ ...withoutSuggestedEdits(span), start: span.start - shift(span.start), end: span.end - shift(span.end) }));
  return { text, spans: normalizeEmphasis(kept) };
}

export function sameFormat(left: EmphasisFormat | null | undefined, right: EmphasisFormat | null | undefined): boolean {
  const a = formatOf(left);
  const b = formatOf(right);
  return EMPHASIS_KINDS.every((kind) => Boolean(a[kind]) === Boolean(b[kind])) && EMPHASIS_VALUE_KEYS.every((key) => (a[key] ?? null) === (b[key] ?? null));
}

/** Combine formats that apply to the same text: on/off kinds add up, a later colour wins. */
export function mergeFormats(formats: Array<EmphasisFormat | null | undefined>): EmphasisFormat {
  const merged: EmphasisFormat = {};
  for (const format of formats) {
    const clean = formatOf(format);
    for (const kind of EMPHASIS_KINDS) {
      if (clean[kind]) {
        merged[kind] = true;
      }
    }
    for (const key of EMPHASIS_VALUE_KEYS) {
      if (clean[key]) {
        merged[key] = clean[key];
      }
    }
  }
  return merged;
}

/** The emphasis at one character offset. */
export function emphasisAt(spans: EmphasisSpan[] | null | undefined, offset: number): EmphasisFormat {
  return mergeFormats((spans ?? []).filter((span) => span.start <= offset && offset < span.end));
}

/** Spans clipped to [start, end) and rebased so `start` becomes 0. */
export function sliceEmphasis(spans: EmphasisSpan[] | null | undefined, start: number, end: number): EmphasisSpan[] {
  const result: EmphasisSpan[] = [];
  for (const span of spans ?? []) {
    const from = Math.max(span.start, start);
    const to = Math.min(span.end, end);
    if (from < to && hasEmphasis(span)) {
      result.push({ ...formatOf(span), start: from - start, end: to - start });
    }
  }
  return normalizeEmphasis(result);
}

export function shiftEmphasis(spans: EmphasisSpan[] | null | undefined, delta: number): EmphasisSpan[] {
  return (spans ?? []).map((span) => ({ ...span, start: span.start + delta, end: span.end + delta }));
}

/** Sorted, non-overlapping spans with adjacent equal formats merged and empty or plain spans dropped. */
export function normalizeEmphasis(spans: EmphasisSpan[] | null | undefined): EmphasisSpan[] {
  const list = (spans ?? []).filter((span) => span.end > span.start && hasEmphasis(span));
  if (!list.length) {
    return [];
  }
  // Resolve overlaps by combining formats per character boundary.
  const boundaries = new Set<number>();
  for (const span of list) {
    boundaries.add(span.start);
    boundaries.add(span.end);
  }
  const points = [...boundaries].sort((a, b) => a - b);
  const result: EmphasisSpan[] = [];
  for (let index = 0; index + 1 < points.length; index += 1) {
    const start = points[index];
    const end = points[index + 1];
    const format = mergeFormats(list.filter((span) => span.start <= start && end <= span.end));
    if (!hasEmphasis(format)) {
      continue;
    }
    const last = result[result.length - 1];
    if (last && last.end === start && sameFormat(last, format)) {
      last.end = end;
    } else {
      result.push({ ...format, start, end });
    }
  }
  return result;
}

/**
 * Merge spans of identical format that are separated only by spaces (not line
 * breaks): "**key** **point**" and a bold phrase read the same way.
 */
export function bridgeEmphasisGaps(text: string, spans: EmphasisSpan[] | null | undefined): EmphasisSpan[] {
  const result: EmphasisSpan[] = [];
  for (const span of normalizeEmphasis(spans)) {
    const last = result[result.length - 1];
    // A suggested edit covers exactly its own text: the space between two is not suggested.
    if (last && sameFormat(last, span) && !hasSuggestedEdits([span]) && /^[^\S\n]*$/.test(text.slice(last.end, span.start))) {
      last.end = span.end;
    } else {
      result.push({ ...span });
    }
  }
  return result;
}

/** The single format covering all of [start, end), or null when the range mixes formats (or is empty). */
export function uniformEmphasis(spans: EmphasisSpan[] | null | undefined, start: number, end: number): EmphasisFormat | null {
  if (end <= start) {
    return null;
  }
  const first = emphasisAt(spans, start);
  for (let offset = start; offset < end; offset += 1) {
    if (!sameFormat(first, emphasisAt(spans, offset))) {
      return null;
    }
  }
  return first;
}

/* ------------------------------------------------------------------------- */
/* Rendering: plain text + spans -> marked text                              */
/* ------------------------------------------------------------------------- */

/** Opening markers outermost first: colour tags, then sup/sub tags, then the inline markers. */
function markerSequence(format: EmphasisFormat): string[][] {
  const clean = formatOf(format);
  const pairs: string[][] = [];
  if (clean.suggestedDeletion) {
    pairs.push(["{--", "--}"]);
  }
  if (clean.suggestedInsertion) {
    pairs.push(["{++", "++}"]);
  }
  if (clean.color) {
    pairs.push([`{color=${clean.color}}`, "{/color}"]);
  }
  if (clean.highlightColor) {
    pairs.push([`{bg=${clean.highlightColor}}`, "{/bg}"]);
  }
  if (clean.superscript) {
    pairs.push(["{sup}", "{/sup}"]);
  }
  if (clean.subscript) {
    pairs.push(["{sub}", "{/sub}"]);
  }
  for (const kind of EMPHASIS_KINDS) {
    const marker = EMPHASIS_MARKERS[kind];
    // A coloured highlight is written as its {bg} tag, not ==.
    if (marker && clean[kind] && !(kind === "highlight" && clean.highlightColor)) {
      pairs.push([marker, marker]);
    }
  }
  return pairs;
}

function openMarkers(format: EmphasisFormat): string {
  return markerSequence(format).map(([open]) => open).join("");
}

function closeMarkers(format: EmphasisFormat): string {
  return markerSequence(format).map(([, close]) => close).reverse().join("");
}

interface FormatRun {
  text: string;
  format: EmphasisFormat;
}

/**
 * Split text into runs of uniform format. Whitespace and line breaks are never
 * inside a formatted run at its edges, so markers hug words the way a model
 * expects to read and write them.
 */
function formatRuns(text: string, spans: EmphasisSpan[] | null | undefined, offset: number): FormatRun[] {
  const normalized = normalizeEmphasis(sliceEmphasis(spans, offset, offset + text.length));
  const runs: FormatRun[] = [];
  const push = (piece: string, format: EmphasisFormat) => {
    if (!piece) {
      return;
    }
    const last = runs[runs.length - 1];
    if (last && sameFormat(last.format, format)) {
      last.text += piece;
    } else {
      runs.push({ text: piece, format: formatOf(format) });
    }
  };
  let cursor = 0;
  for (const span of normalized) {
    if (span.start > cursor) {
      push(text.slice(cursor, span.start), {});
    }
    const format = formatOf(span);
    // Formatted pieces per line; edge whitespace goes to the plain side,
    // except that a suggested edit keeps its spaces and line breaks (they are
    // part of what it adds or removes).
    const edges = suggestedEditsOf(format);
    const piece = text.slice(span.start, span.end);
    const lines = piece.split("\n");
    lines.forEach((line, index) => {
      const leading = line.length - line.trimStart().length;
      const trailing = line.length - line.trimEnd().length;
      const core = line.slice(leading, line.length - trailing);
      push(line.slice(0, leading), edges);
      push(core, format);
      push(line.slice(line.length - trailing), edges);
      if (index < lines.length - 1) {
        push("\n", edges);
      }
    });
    cursor = span.end;
  }
  push(text.slice(cursor), {});
  return runs;
}

/** Plain text with emphasis markers, as the model reads it. */
export function renderEmphasis(text: string, spans: EmphasisSpan[] | null | undefined, offset = 0): string {
  if (!spans?.length) {
    return text;
  }
  return formatRuns(text, spans, offset)
    .map((run) => (hasEmphasis(run.format) ? `${openMarkers(run.format)}${run.text}${closeMarkers(run.format)}` : run.text))
    .join("");
}

/**
 * Like `renderEmphasis`, but every whitespace-delimited word carries its own
 * markers ("**key** **point**" instead of "**key point**"). Diffs computed on
 * this form never split a marker pair across segments, so each diff segment
 * renders on its own.
 */
export function renderEmphasisPerWord(text: string, spans: EmphasisSpan[] | null | undefined, offset = 0): string {
  if (!spans?.length) {
    return text;
  }
  return formatRuns(text, spans, offset)
    .map((run) => {
      if (!hasEmphasis(run.format)) {
        return run.text;
      }
      return run.text
        .split(/(\s+)/)
        .map((part) => (part && !/^\s+$/.test(part) ? `${openMarkers(run.format)}${part}${closeMarkers(run.format)}` : part))
        .join("");
    })
    .join("");
}

/* ------------------------------------------------------------------------- */
/* Parsing: marked text -> plain text + spans                                */
/* ------------------------------------------------------------------------- */

type TagKind = "color" | "bg" | "sup" | "sub" | "ins" | "del";

interface MarkerToken {
  index: number;
  kind: EmphasisKind;
  length: number;
  role: "open" | "close" | "literal";
  /** Explicit tags ({color=#…}…{/color}) pair by name, not by spacing. */
  tag?: { name: TagKind; closing: boolean; value: string | null };
}

const TAG = /^\{(\/?)(color|bg|sup|sub)(?:=(#?[0-9A-Fa-f]{3}(?:[0-9A-Fa-f]{3})?))?\}/;

function tokenizeMarkers(marked: string): MarkerToken[] {
  const tokens: MarkerToken[] = [];
  let index = 0;
  while (index < marked.length) {
    const char = marked[index];
    const next = marked[index + 1];
    // Suggested edits: {++inserted++} and {--deleted--}, paired like tags.
    const edit = marked.startsWith("{++", index) || marked.startsWith("++}", index) ? "ins" : marked.startsWith("{--", index) || marked.startsWith("--}", index) ? "del" : null;
    if (edit) {
      tokens.push({ index, kind: edit === "ins" ? "suggestedInsertion" : "suggestedDeletion", length: 3, role: "literal", tag: { name: edit, closing: char !== "{", value: null } });
      index += 3;
      continue;
    }
    if (char === "{") {
      const tag = TAG.exec(marked.slice(index, index + 20));
      const closing = tag?.[1] === "/";
      const name = tag?.[2] as TagKind | undefined;
      const value = tag?.[3] ? normalizeColor(tag[3]) : null;
      // An opening colour tag needs its colour; a closing tag takes none.
      if (tag && name && (closing ? !tag[3] : (name === "color" || name === "bg") === Boolean(value))) {
        const kind: EmphasisKind = name === "sup" ? "superscript" : name === "sub" ? "subscript" : "highlight";
        tokens.push({ index, kind, length: tag[0].length, role: "literal", tag: { name, closing, value } });
        index += tag[0].length;
        continue;
      }
    }
    if (char === "*" && next === "*") {
      tokens.push({ index, kind: "bold", length: 2, role: "literal" });
      index += 2;
      continue;
    }
    if (char === "*") {
      tokens.push({ index, kind: "italic", length: 1, role: "literal" });
      index += 1;
      continue;
    }
    if (char === "_" && next === "_") {
      tokens.push({ index, kind: "underline", length: 2, role: "literal" });
      index += 2;
      continue;
    }
    if (char === "~" && next === "~") {
      tokens.push({ index, kind: "strike", length: 2, role: "literal" });
      index += 2;
      continue;
    }
    if (char === "=" && next === "=") {
      tokens.push({ index, kind: "highlight", length: 2, role: "literal" });
      index += 2;
      continue;
    }
    index += 1;
  }
  return tokens;
}

function isSpace(char: string | undefined): boolean {
  return char === undefined || /\s/.test(char);
}

/** The format one paired token contributes. */
function tokenFormat(token: MarkerToken): EmphasisFormat {
  if (token.tag?.name === "color") {
    return { color: token.tag.value ?? undefined };
  }
  if (token.tag?.name === "bg") {
    return { highlight: true, highlightColor: token.tag.value ?? undefined };
  }
  return { [token.kind]: true };
}

/**
 * Strip emphasis markers and return the plain text with the spans they
 * described. Inline markers pair per kind in order; a marker that cannot open
 * (no text follows it), cannot close (space before it), or never finds its
 * partner is left in the text as literal characters, so stray asterisks in
 * prose survive untouched. Tags ({color=#…}, {bg=#…}, {sup}, {sub}) pair with
 * their closing tag; an unpaired tag stays literal too.
 */
export function parseEmphasis(marked: string): { text: string; spans: EmphasisSpan[] } {
  const tokens = tokenizeMarkers(marked);
  if (!tokens.length) {
    return { text: marked, spans: [] };
  }
  const open: Partial<Record<EmphasisKind, MarkerToken>> = {};
  const openTags: Partial<Record<TagKind, MarkerToken[]>> = {};
  const partner = new Map<MarkerToken, MarkerToken>();
  for (const token of tokens) {
    if (token.tag) {
      const stack = (openTags[token.tag.name] ??= []);
      if (!token.tag.closing) {
        stack.push(token);
      } else {
        const opener = stack.pop();
        if (opener) {
          opener.role = "open";
          token.role = "close";
          partner.set(token, opener);
        }
      }
      continue;
    }
    const before = marked[token.index - 1];
    const after = marked[token.index + token.length];
    const nextTokenAdjacent = tokens.some((other) => other !== token && other.index === token.index + token.length);
    const previousTokenAdjacent = tokens.some((other) => other !== token && other.index + other.length === token.index);
    const opener = open[token.kind];
    if (opener) {
      // Close when text (or another closing marker) precedes it.
      if (!isSpace(before) || previousTokenAdjacent) {
        token.role = "close";
        opener.role = "open";
        partner.set(token, opener);
        delete open[token.kind];
        continue;
      }
    }
    if (!opener && (!isSpace(after) || nextTokenAdjacent)) {
      open[token.kind] = token;
      continue;
    }
  }

  let text = "";
  const spans: EmphasisSpan[] = [];
  const starts = new Map<MarkerToken, number>();
  let cursor = 0;
  for (const token of tokens) {
    text += marked.slice(cursor, token.index);
    cursor = token.index + token.length;
    if (token.role === "literal") {
      text += marked.slice(token.index, cursor);
      continue;
    }
    if (token.role === "open") {
      starts.set(token, text.length);
      continue;
    }
    const opener = partner.get(token);
    const start = opener ? starts.get(opener) ?? text.length : text.length;
    if (opener && text.length > start) {
      spans.push({ ...formatOf(tokenFormat(opener)), start, end: text.length });
    }
  }
  text += marked.slice(cursor);
  return { text, spans: bridgeEmphasisGaps(text, spans) };
}

/** True when the text carries at least one paired emphasis marker. */
export function hasEmphasisMarkers(marked: string): boolean {
  return parseEmphasis(marked).spans.length > 0;
}

/* ------------------------------------------------------------------------- */
/* Carrying emphasis through an edit the model made in plain text            */
/* ------------------------------------------------------------------------- */

/**
 * Emphasis for a replacement written without markers: words kept from the
 * original keep their emphasis; inserted words take the emphasis of the kept
 * word before them (what Word does when you type inside bold text). A rewrite
 * with nothing in common keeps the original's emphasis only when the whole
 * original was uniformly emphasised.
 */
export function carryEmphasis(original: string, originalSpans: EmphasisSpan[] | null | undefined, replacement: string): EmphasisSpan[] {
  if (!originalSpans?.length || !replacement) {
    return [];
  }
  const segments = wordDiffSegments(original, replacement);
  if (!segments) {
    const uniform = uniformEmphasis(originalSpans, 0, original.length);
    return uniform && hasEmphasis(uniform) ? [{ ...uniform, start: 0, end: replacement.length }] : [];
  }
  const spans: EmphasisSpan[] = [];
  let originalCursor = 0;
  let replacementCursor = 0;
  let inherited: EmphasisFormat = {};
  for (const segment of segments) {
    if (segment.type === "del") {
      originalCursor += segment.text.length;
      continue;
    }
    if (segment.type === "same") {
      // Copy the original's emphasis word by word.
      let local = 0;
      for (const part of segment.text.split(/(\s+)/)) {
        if (!part) {
          continue;
        }
        const format = uniformEmphasis(originalSpans, originalCursor + local, originalCursor + local + part.length)
          ?? emphasisAt(originalSpans, originalCursor + local);
        if (hasEmphasis(format) && !/^\s+$/.test(part)) {
          spans.push({ ...format, start: replacementCursor + local, end: replacementCursor + local + part.length });
        }
        if (!/^\s+$/.test(part)) {
          inherited = format;
        }
        local += part.length;
      }
      originalCursor += segment.text.length;
      replacementCursor += segment.text.length;
      continue;
    }
    if (hasEmphasis(inherited) && segment.text.trim()) {
      const leading = segment.text.length - segment.text.trimStart().length;
      const trailing = segment.text.length - segment.text.trimEnd().length;
      spans.push({ ...inherited, start: replacementCursor + leading, end: replacementCursor + segment.text.length - trailing });
    }
    replacementCursor += segment.text.length;
  }
  return bridgeEmphasisGaps(replacement, spans);
}

/** The text cut into consecutive pieces of uniform emphasis (whitespace included), for hosts that emit formatted runs. */
export function splitByEmphasis(text: string, spans: EmphasisSpan[] | null | undefined): Array<{ text: string; format: EmphasisFormat }> {
  const pieces: Array<{ text: string; format: EmphasisFormat }> = [];
  let cursor = 0;
  for (const span of normalizeEmphasis(sliceEmphasis(spans, 0, text.length))) {
    if (span.start > cursor) {
      pieces.push({ text: text.slice(cursor, span.start), format: {} });
    }
    pieces.push({ text: text.slice(span.start, span.end), format: formatOf(span) });
    cursor = span.end;
  }
  if (cursor < text.length) {
    pieces.push({ text: text.slice(cursor), format: {} });
  }
  return pieces.filter((piece) => piece.text);
}

/**
 * Emphasis spans over a text assembled from formatted pieces (a Word
 * paragraph's word ranges, an editor's text nodes): each piece contributes
 * its format at its position.
 */
export function emphasisFromPieces(pieces: Array<{ text: string; format: EmphasisFormat | null | undefined }>, offset = 0): EmphasisSpan[] {
  const spans: EmphasisSpan[] = [];
  let cursor = offset;
  for (const piece of pieces) {
    if (piece.text && hasEmphasis(piece.format)) {
      spans.push({ ...formatOf(piece.format), start: cursor, end: cursor + piece.text.length });
    }
    cursor += piece.text.length;
  }
  return normalizeEmphasis(spans);
}
