import type { CSSProperties, ReactNode } from "react";
import { parseEmphasis, renderEmphasisPerWord } from "./emphasis";
import type { AiSuggestion } from "./shared";
import "./emphasisView.css";

type Rgb = [number, number, number];

/** The pane's own surfaces in each theme (cards sit on --paper); a document colour must read on them. */
const LIGHT_SURFACE: Rgb = [255, 255, 255];
const DARK_SURFACE: Rgb = [34, 38, 44];
const MIN_CONTRAST = 4.5;

function parseHex(color: string): Rgb | null {
  const hex = color.trim().replace(/^#/, "");
  if (!/^([0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) {
    return null;
  }
  const full = hex.length === 3 ? [...hex].map((digit) => digit + digit).join("") : hex;
  return [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16)) as Rgb;
}

function toHex(rgb: Rgb): string {
  return `#${rgb.map((value) => Math.round(Math.max(0, Math.min(255, value))).toString(16).padStart(2, "0")).join("")}`;
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((value) => {
    const channel = value / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function toHsl([r, g, b]: Rgb): [number, number, number] {
  const [rn, gn, bn] = [r / 255, g / 255, b / 255];
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) {
    return [0, 0, l];
  }
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === rn ? (gn - bn) / d + (gn < bn ? 6 : 0) : max === gn ? (bn - rn) / d + 2 : (rn - gn) / d + 4;
  return [h / 6, s, l];
}

function fromHsl([h, s, l]: [number, number, number]): Rgb {
  if (!s) {
    return [l * 255, l * 255, l * 255];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channel = (t: number) => {
    const u = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    return 255 * (u < 1 / 6 ? p + (q - p) * 6 * u : u < 1 / 2 ? q : u < 2 / 3 ? p + (q - p) * (2 / 3 - u) * 6 : p);
  };
  return [channel(h + 1 / 3), channel(h), channel(h - 1 / 3)];
}

/**
 * A document's text colour as the pane shows it on `theme`'s surface: the
 * same hue, readable there. The document was coloured for a white page, so on
 * the dark pane its lightness is flipped first (near-black text becomes
 * near-white, dark red a lighter red), as a dark-mode reader inverts a page;
 * then, on either theme, lightness moves away from the surface until the text
 * reaches a 4.5:1 contrast.
 */
export function readableDocumentColor(color: string, theme: "light" | "dark"): string {
  const rgb = parseHex(color);
  if (!rgb) {
    return color;
  }
  const surface = theme === "dark" ? DARK_SURFACE : LIGHT_SURFACE;
  let [h, s, l] = toHsl(rgb);
  if (theme === "dark") {
    l = 1 - l;
  }
  const step = theme === "dark" ? 0.02 : -0.02;
  let candidate = fromHsl([h, s, l]);
  while (contrastRatio(candidate, surface) < MIN_CONTRAST && l > 0 && l < 1) {
    l = Math.max(0, Math.min(1, l + step));
    candidate = fromHsl([h, s, l]);
  }
  return toHex(candidate);
}

/** Text on a document highlight: whichever of dark or light ink reads better on that colour, in either theme. */
export function inkOnHighlight(color: string): string | undefined {
  const rgb = parseHex(color);
  if (!rgb) {
    return undefined;
  }
  const dark: Rgb = [17, 17, 17];
  return contrastRatio(dark, rgb) >= contrastRatio([255, 255, 255], rgb) ? "#111111" : "#ffffff";
}

/**
 * Both sides of a suggestion as marker text, one marker pair per word, ready
 * for a word diff whose every segment then renders on its own (a pair never
 * straddles two segments). Suggestions without emphasis pass through.
 */
export function markedSides(suggestion: Pick<AiSuggestion, "original" | "replacement" | "emphasis">): { original: string; replacement: string; marked: boolean } {
  const emphasis = suggestion.emphasis;
  if (!emphasis || (!emphasis.original.length && !emphasis.replacement.length)) {
    return { original: suggestion.original, replacement: suggestion.replacement, marked: false };
  }
  return {
    original: renderEmphasisPerWord(suggestion.original, emphasis.original),
    replacement: renderEmphasisPerWord(suggestion.replacement, emphasis.replacement),
    marked: true
  };
}

/**
 * Marker text as React nodes: **bold**, *italic*, __underline__, ~~strike~~,
 * ==highlight== and the colour and sup/sub tags become strong, em, u, s,
 * mark, coloured spans, sup and sub; a pending suggested edit ({++…++},
 * {--…--}) becomes ins or del. `plain` renders each
 * unformatted piece (so a caller can turn line breaks into ¶ marks).
 */
export function renderMarked(text: string, plain: (piece: string) => ReactNode = (piece) => piece): ReactNode {
  const { text: content, spans } = parseEmphasis(text);
  if (!spans.length) {
    return plain(content);
  }
  const nodes: ReactNode[] = [];
  let cursor = 0;
  spans.forEach((span, index) => {
    if (span.start > cursor) {
      nodes.push(<span key={`plain-${index}`}>{plain(content.slice(cursor, span.start))}</span>);
    }
    let node: ReactNode = plain(content.slice(span.start, span.end));
    if (span.highlight) {
      // The mark sets its own ink, so text on a highlight reads on the highlight, not on the pane.
      node = span.highlightColor ? <mark style={{ backgroundColor: span.highlightColor, color: inkOnHighlight(span.highlightColor) }}>{node}</mark> : <mark>{node}</mark>;
    }
    if (span.color) {
      // The document's colour, kept readable on the pane's surface in its current theme (emphasisView.css).
      const style = { "--doc-color-light": readableDocumentColor(span.color, "light"), "--doc-color-dark": readableDocumentColor(span.color, "dark") } as CSSProperties;
      node = <span className="doc-color" style={style}>{node}</span>;
    }
    if (span.superscript) {
      node = <sup>{node}</sup>;
    }
    if (span.subscript) {
      node = <sub>{node}</sub>;
    }
    if (span.strike) {
      node = <s>{node}</s>;
    }
    if (span.underline) {
      node = <u>{node}</u>;
    }
    if (span.italic) {
      node = <em>{node}</em>;
    }
    if (span.bold) {
      node = <strong>{node}</strong>;
    }
    // A pending suggested edit in the document, as Docs shows one: added text underlined, removed text struck through.
    if (span.suggestedInsertion) {
      node = <ins className="doc-suggested-insertion" title="Suggested in the document, not yet accepted">{node}</ins>;
    }
    if (span.suggestedDeletion) {
      node = <del className="doc-suggested-deletion" title="Suggested for deletion in the document, not yet accepted">{node}</del>;
    }
    nodes.push(<span key={`emphasis-${index}`}>{node}</span>);
    cursor = span.end;
  });
  if (cursor < content.length) {
    nodes.push(<span key="tail">{plain(content.slice(cursor))}</span>);
  }
  return <>{nodes}</>;
}
