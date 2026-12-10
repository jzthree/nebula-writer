import { newAiRunId } from "../sidecarClient";
/**
 * Nebula Writer — Word task pane container.
 *
 * Owns every piece of state and every Office.js / sidecar interaction:
 *  - boots the Word host, reads the document snapshot, and tracks the
 *    author's focus (selection, caret paragraph, pages on screen) live;
 *  - shares that window state with the sidecar so terminal/MCP agents on the
 *    same document know where the author is;
 *  - runs a chat-style conversation: each of the author's turns records what
 *    was sent (scope, size, window state, engine), each assistant turn owns
 *    the suggestions it staged;
 *  - lands suggestions in Word as tracked changes or comments, and keeps the
 *    conversation in step with the shared Writer session.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AI_ATTACHMENT_LIMIT, type AiActivityEntry, type AiAttachment, type AiConversationDecision, type AiConversationTurn, type AiModelOptions, type AiProviderCatalog, type AiSuggestion, type LocalAiProviderName, type SuggestionStatus, type WordLiveSuggestionRequest, type WordLiveSuggestionResponse, type AiRunRecord, type WriterChatMessage, DEFAULT_AI_TOOL_ACCESS, isAiToolAccess, type AiToolAccess, AI_DOCUMENT_IMAGE_LIMIT, type AiDocumentImage, type AiImageReplacement, type AiFocusDecision, type AiRequestFocus, type SelectionContext, DEFAULT_WRITING_STYLE, WRITING_STYLES, type WritingStyleId } from "../shared";
import { rebaseSuggestion } from "../autoheal";
import type { HealthResponse } from "../sidecarClient";
import { generalBuiltInRoutines, r01BuiltInRoutines } from "../writingRoutines";
import {
  buildHostContext,
  describeFocus,
  describePages,
  excerpt,
  nearestHeading,
  paragraphAtOffset,
  resolveScope,
  updateFocusTrail,
  wordCount,
  type FocusTrailEntry,
  type RequestScope,
  type WordDocumentSnapshot,
  type WordFocusState
} from "./wordContext";
import {
  applySuggestions,
  chooseMatchIndex,
  commentSuggestion,
  detectCapabilities,
  findSuggestionMatches,
  locateSuggestion,
  readDocumentSnapshot,
  readFocus,
  subscribeParagraphChanges,
  subscribeSelectionChanges,
  waitForWordHost,
  type WordCapabilities, applyTableEdit, rejectTrackedRevisions, commentInlinePicture, deletePicture, insertPicture, readInlinePictureBase64, replaceInlinePicture, selectInlinePicture, selectTable } from "./hostBridge";
import { findEditTarget } from "../tables";
import { anchorSelection, joinHeldMessages, selectionExcerpt, steerMessageBody, type HeldMessage } from "../steerMessage";
import { revertSuggestionOf } from "../revertSuggestion";
import type { ParagraphPreview } from "../editedParagraph";
import { bodyParagraphPreview } from "./paragraphPreview";
import {
  appendSessionChat,
  fetchHealth,
  fetchModelCatalog,
  fetchSessionSuggestions,
  pushWordContext,
  requestWordSuggestions,
  subscribeWriterEvents,
  updateSuggestionStatus,
  uploadAttachment, fetchImageAsBase64, uploadDocumentImage, steerRun, awaitWordRun, stopWordRun, RunGoneError } from "./writerClient";
import { finishedReply, replyText, stagedSuggestions } from "../runReply";
import { isLocalAiProvider, providerCliName, providerName } from "../providers";
import {
  WordPane,
  type CardState,
  type CapabilityRow,
  type ChatTurn,
  type HostStatus,
  type Notice,
  type PresetOption,
  type RequestState,
  type ScopeOption,
  type SentSummary,
  type SidecarStatus
} from "./WordPane";
import type { MockWordHost } from "./mockOffice";
import { ConversationSync, conversationTag, type ConversationState } from "../conversationSync";
import { loadedEntryScript, reloadPaneIfOutdated, servedEntryScript } from "./paneUpdate";
import { extensionHostIsOutdated, hostWantsReload, reloadHost } from "../gdocs/scriptBridge";
import { readDocumentIdentity, type DocumentIdentity } from "./hostBridge";
import { fetchConversationChangesFromSidecar, fetchConversationFromSidecar, resetConversationOnSidecar, writeConversationToSidecar, type StoredConversationChanges } from "../sidecarClient";

interface ModelPreference {
  model: string | null;
  reasoning: string | null;
  /** Codex speed tier (default, fast, ultrafast); null = Writer's default (Fast). */
  speed?: string | null;
}

interface PaneSettings {
  requesterName: string;
  trackChanges: "always" | "word";
  /** Hosts without tracked changes: colour the text Writer changed so it stands out. */
  highlightChanges: boolean;
  shareWithAgents: boolean;
  mirrorChat: boolean;
  toolAccess: AiToolAccess;
  /** Opt-in: draft each answer this many times in parallel and let a final pass choose or combine (1 = off). */
  parallelDrafts: number;
  /** The journal-style skill to follow (General academic unless chosen). */
  writingStyle: WritingStyleId;
  provider: LocalAiProviderName;
  scope: RequestScope;
  models: Partial<Record<LocalAiProviderName, ModelPreference>>;
}

interface WordPreset extends PresetOption {
  scope?: RequestScope;
}

const SETTINGS_KEY = "nebula-writer:word-pane:settings";
const DEFAULT_SETTINGS: PaneSettings = {
  requesterName: "",
  trackChanges: "always",
  highlightChanges: true,
  shareWithAgents: true,
  mirrorChat: true,
  toolAccess: DEFAULT_AI_TOOL_ACCESS,
  parallelDrafts: 1,
  writingStyle: DEFAULT_WRITING_STYLE,
  provider: "claude",
  scope: "auto",
  models: {}
};

// Word runs the add-in's reads on its own thread, so reads while the author
// types are felt as lag: everything below waits for a pause in typing.
const FOCUS_DEBOUNCE_MS = 250;
/** No edits for this long counts as a pause in typing. */
const TYPING_IDLE_MS = 1_500;
/** Pages on screen (a layout query): refreshed only on this idle poll. */
const VIEWPORT_POLL_MS = 4_000;
/**
 * Whole-document re-reads (every paragraph's text, style and font) are heavy
 * on a long document and run on Word's thread: they wait until the author
 * has neither typed nor moved the caret for this long — a pause to think
 * mid-sentence is not a break — or run at once when the author turns to the
 * pane. Requests and Re-sync read afresh regardless.
 */
const BACKGROUND_IDLE_MS = 5_000;
const SNAPSHOT_POLL_MS = 20_000;
const SNAPSHOT_STALE_THROTTLE_MS = 3_000;
const CONTEXT_PUSH_DEBOUNCE_MS = 700;
const HEALTH_POLL_MS = 30_000;
/** A model list that came back empty is asked for again after this, doubling up to the cap. */
const EMPTY_CATALOG_RETRY_MS = 30_000;
const EMPTY_CATALOG_RETRY_MAX_MS = 10 * 60_000;
/** After Stop, how long to wait for the run's last answer (with what it kept) before giving up on it. */
const STOP_ANSWER_WAIT_MS = 20_000;

/** One agent run going on in this pane (several can run at once). */
interface PaneRun {
  runId: string;
  /** The reply turn it fills. */
  turnId: string;
  controller: AbortController;
  /** Stop was pressed: the run is ending on the sidecar, and its last answer (what it kept) is on the way. */
  stopping: boolean;
  /** The sidecar has the run (it answered the request, or the pane picked the run up again). */
  accepted: boolean;
  /** The selection the request went out with (a steered message names a newer one). */
  sentSelection: SelectionContext | null;
  /** What it was asked and where: told to agents that start while it runs. */
  instruction: string;
  scope: string | null;
  /** Started while another ran: its own CLI session, not the document's. */
  parallel: boolean;
  /** Started in another pane on this document (another window): followed here, its result applied here too. */
  following?: boolean;
  /** Messages sent into it, by the text the sidecar holds: one it never delivered comes back as that text. */
  steered: Map<string, HeldMessage>;
}

/** A message waiting for a run to end (null: for no run in particular), with the passage selected when it was written. */
interface QueuedMessage extends HeldMessage {
  afterRunId: string | null;
}

const QUEUED_NOTICE = "This turn can't take new input right now — your message is queued and goes out when it finishes.";

/**
 * The focus a message goes out with when it was written about `selection`
 * (a queued one): that passage, with the caret at its start.
 */
function focusOnPassage(live: WordFocusState | null, selection: SelectionContext | null, snap: WordDocumentSnapshot): WordFocusState {
  const base: WordFocusState = live ?? { selection: null, cursorOffset: 0, cursorParagraphIndex: null, viewport: null, capturedAt: snap.capturedAt, stale: false };
  return selection
    ? { ...base, selection, cursorOffset: selection.from, cursorParagraphIndex: paragraphAtOffset(snap.paragraphs, selection.from)?.index ?? null }
    : { ...base, selection: null };
}

interface AskOverrides {
  instruction?: string;
  focus?: AiRequestFocus | null;
  /** The running reply to send it into; null starts a new agent; undefined = the default (into the running reply). */
  into?: string | null;
  /** The passage it was written about (a queued message's); undefined = what is selected as it goes out. */
  selection?: SelectionContext | null;
}

function clipText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
const MAX_TURNS = 200;

/** Card detail of a pending card the user applied and then reverted. */
const REVERTED_DETAIL = "reverted";

/** What the document holds for a card the user acted on, for a message about it. */
function focusDecision(state: CardState | undefined): AiFocusDecision | null {
  switch (state?.outcome) {
    case "applied":
      return "applied";
    case "dismissed":
      return "dismissed";
    case "decided-elsewhere":
      return state.detail?.startsWith("accepted") ? "applied" : "dismissed";
    case null:
    case undefined:
      return state?.detail === REVERTED_DETAIL ? "reverted" : null;
    default:
      return null;
  }
}
const DEFAULT_CARD_STATE: CardState = { matchIndex: 0, matches: null, heading: null, paragraphIndex: null, outcome: null, detail: null, error: null };
/** Turns restored from (or fetched back into) the transcript at a time. */
const CONVERSATION_PAGE_TURNS = 40;
/** Turns the pane makes up when restoring (never saved): their ids start with this. */
const RESTORED_TURN_PREFIX = "restored-";

const WORD_PRESETS: WordPreset[] = [
  { group: "This document", id: "word-paragraph", label: "Tighten this paragraph", scope: "paragraph", instruction: "Tighten the paragraph at my caret: remove hedging and filler, keep every claim, citation, and number exactly, and make each sentence carry one idea." },
  { group: "This document", id: "word-selection", label: "Polish the selection", scope: "selection", instruction: "Improve the selected text for clarity, flow, and reviewer impact without changing its meaning. Return concise anchored edits." },
  { group: "This document", id: "word-viewport", label: "Review the visible pages", scope: "viewport", instruction: "Review the pages on my screen as a critical reviewer. Propose the highest-impact edits for clarity, logic, and precision; flag any claim that needs support as an advisory note." },
  { group: "This document", id: "word-here", label: "What's weak right here?", scope: "paragraph", instruction: "Look at the passage where my caret is and the sentences around it. Point out the single weakest sentence and propose a stronger version; leave everything else alone." }
];

function loadSettings(): PaneSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) {
      return DEFAULT_SETTINGS;
    }
    const parsed = JSON.parse(raw) as Partial<PaneSettings>;
    const models: PaneSettings["models"] = {};
    for (const provider of ["claude", "codex", "antigravity"] as const) {
      const entry = parsed.models?.[provider];
      if (entry && typeof entry === "object") {
        models[provider] = {
          model: typeof entry.model === "string" && entry.model.trim() ? entry.model.trim() : null,
          reasoning: typeof entry.reasoning === "string" && entry.reasoning.trim() ? entry.reasoning.trim() : null,
          speed: typeof entry.speed === "string" && entry.speed.trim() ? entry.speed.trim() : null
        };
      }
    }
    return {
      requesterName: typeof parsed.requesterName === "string" ? parsed.requesterName : DEFAULT_SETTINGS.requesterName,
      trackChanges: parsed.trackChanges === "word" ? "word" : "always",
      highlightChanges: typeof parsed.highlightChanges === "boolean" ? parsed.highlightChanges : DEFAULT_SETTINGS.highlightChanges,
      shareWithAgents: typeof parsed.shareWithAgents === "boolean" ? parsed.shareWithAgents : DEFAULT_SETTINGS.shareWithAgents,
      mirrorChat: typeof parsed.mirrorChat === "boolean" ? parsed.mirrorChat : DEFAULT_SETTINGS.mirrorChat,
      toolAccess: isAiToolAccess(parsed.toolAccess) ? parsed.toolAccess : DEFAULT_SETTINGS.toolAccess,
      writingStyle: WRITING_STYLES.some((style) => style.id === parsed.writingStyle) ? parsed.writingStyle as WritingStyleId : DEFAULT_WRITING_STYLE,
      parallelDrafts: typeof parsed.parallelDrafts === "number" && Number.isInteger(parsed.parallelDrafts) && parsed.parallelDrafts >= 1 && parsed.parallelDrafts <= 4 ? parsed.parallelDrafts : 1,
      provider: isLocalAiProvider(parsed.provider) ? parsed.provider : DEFAULT_SETTINGS.provider,
      scope: isScope(parsed.scope) ? parsed.scope : "auto",
      models
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function saveSettings(settings: PaneSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Private browsing or a locked-down webview: settings just don't persist.
  }
}

function isScope(value: unknown): value is RequestScope {
  return value === "auto" || value === "selection" || value === "paragraph" || value === "viewport" || value === "document";
}

function mockHost(): MockWordHost | null {
  const mock = (globalThis as { __nebulaMockWord?: MockWordHost }).__nebulaMockWord;
  return mock ?? null;
}

/** What a self-update reload carries over that the saved conversation does not: attachments and a half-typed message. */
const PANE_UPDATE_CHECK_MS = 30_000;
const PANE_CARRY_KEY = "nebula-writer:pane-update-carry";
interface PaneCarry { attachments: AiAttachment[]; instruction: string }
let carried: PaneCarry | null | undefined;
function takeCarry(): PaneCarry | null {
  if (carried === undefined) {
    carried = null;
    try {
      const raw = sessionStorage.getItem(PANE_CARRY_KEY);
      sessionStorage.removeItem(PANE_CARRY_KEY);
      const value = raw ? JSON.parse(raw) as Partial<PaneCarry> : null;
      if (value) {
        carried = { attachments: Array.isArray(value.attachments) ? value.attachments : [], instruction: typeof value.instruction === "string" ? value.instruction : "" };
      }
    } catch {
      // No session storage in this webview: nothing was carried.
    }
  }
  return carried;
}

let turnCounter = 0;
function turnId(): string {
  turnCounter += 1;
  const random = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID().slice(0, 8) : Math.random().toString(36).slice(2, 10);
  return `turn-${Date.now().toString(36)}-${turnCounter}-${random}`;
}

export function App() {
  const [hostStatus, setHostStatus] = useState<HostStatus>("booting");
  const [hostDetail, setHostDetail] = useState("Connecting to the document…");
  /** Why the last read of the document failed; null once one succeeds. */
  const [readError, setReadError] = useState<string | null>(null);
  /** The app this pane runs in, for what it tells the author ("Applying in Google Docs…"). */
  const hostLabel = (): string => capabilitiesRef.current.hostName ?? "Word";
  const readErrorRef = useRef<string | null>(null);
  /** Which document this is, when the host knows that though it cannot read the contents. */
  const [documentIdentity, setDocumentIdentity] = useState<DocumentIdentity | null>(null);
  const documentIdentityRef = useRef<DocumentIdentity | null>(null);
  documentIdentityRef.current = documentIdentity;
  const [capabilities, setCapabilities] = useState<WordCapabilities>(() => detectCapabilities(false));
  const [snapshot, setSnapshot] = useState<WordDocumentSnapshot | null>(null);
  const [focus, setFocus] = useState<WordFocusState | null>(null);
  const [trail, setTrail] = useState<FocusTrailEntry[]>([]);
  const [sidecarStatus, setSidecarStatus] = useState<SidecarStatus>("checking");
  const [sidecarDetail, setSidecarDetail] = useState("Checking the Writer sidecar…");
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [catalogs, setCatalogs] = useState<AiProviderCatalog[] | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [settings, setSettings] = useState<PaneSettings>(loadSettings);
  const [instruction, setInstruction] = useState(() => takeCarry()?.instruction ?? "");
  const [requestState, setRequestState] = useState<RequestState>("idle");
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [suggestions, setSuggestions] = useState<AiSuggestion[]>([]);
  const [cards, setCards] = useState<Record<string, CardState>>({});
  const [activeId, setActiveId] = useState<string | null>(null);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [sharedWithAgents, setSharedWithAgents] = useState(false);
  const [attachments, setAttachments] = useState<AiAttachment[]>(() => takeCarry()?.attachments ?? []);
  // Files still uploading: shown by name at once, and awaited by a send so none is left out.
  const [uploading, setUploading] = useState<Array<{ id: number; name: string }>>([]);
  const uploadsRef = useRef(new Set<Promise<unknown>>());
  const instructionRef = useRef(instruction);
  instructionRef.current = instruction;
  const uploadSeqRef = useRef(0);

  const capabilitiesRef = useRef(capabilities);
  const snapshotRef = useRef<WordDocumentSnapshot | null>(null);
  const focusRef = useRef<WordFocusState | null>(null);
  const trailRef = useRef<FocusTrailEntry[]>([]);
  const settingsRef = useRef(settings);
  const suggestionsRef = useRef<AiSuggestion[]>([]);
  const attachmentsRef = useRef<AiAttachment[]>([]);
  const cardsRef = useRef<Record<string, CardState>>({});
  const catalogsRef = useRef<AiProviderCatalog[] | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const lastPushedTextRef = useRef<string | null>(null);
  const focusInFlightRef = useRef(false);
  const snapshotInFlightRef = useRef<Promise<WordDocumentSnapshot | null> | null>(null);
  const lastStaleRefreshRef = useRef(0);
  const imageUploadsRef = useRef(new Map<string, AiDocumentImage>());
  // Several agents can run at once, each on its own part of the document (New
  // agent). A message sent while they work goes into one of them (the reply the
  // author picked with "Add to this", else the latest); if it cannot take it,
  // it waits and goes out the moment that run ends — in the same thread.
  const runsRef = useRef(new Map<string, PaneRun>());
  const [runCount, setRunCount] = useState(0);
  /** The running reply a message goes into ("Add to this"); null = the latest run. */
  const [steerTarget, setSteerTargetState] = useState<string | null>(null);
  const steerTargetRef = useRef<string | null>(null);
  /** When Word last reported an edit (paragraph change): reads wait for a pause after it. */
  const lastEditAtRef = useRef(0);
  /** Last edit or caret move in the document. */
  const lastActivityAtRef = useRef(0);
  /** The document changed since the last snapshot; re-read at the next break (or when the author turns to the pane). */
  const snapshotDirtyRef = useRef(false);
  const requestBackgroundSnapshotRef = useRef<() => void>(() => undefined);
  const askRef = useRef<((overrides?: AskOverrides) => Promise<void>) | null>(null);
  const patchCardRef = useRef<((id: string, patch: Partial<CardState>) => void) | null>(null);
  const resumeRunRef = useRef<((turn: Extract<ChatTurn, { role: "assistant" }>, options?: { following?: boolean }) => Promise<void>) | null>(null);
  const [queued, setQueued] = useState<QueuedMessage | null>(null);
  const queuedRef = useRef<QueuedMessage | null>(null);
  const decisionsRecordedRef = useRef(0);

  const busyRef = useRef(false);
  // Provider conversation ids, keyed by provider + document, so follow-ups
  // resume the CLI's own session ("make it shorter" keeps its referent).
  const agentSessionsRef = useRef<Record<string, string>>({});
  const turnsRef = useRef<ChatTurn[]>([]);
  // The conversation is saved per document in the sidecar and restored when
  // the document is opened again (server/conversation-store.ts).
  const conversationKeyRef = useRef<string | null>(null);
  const [conversationReady, setConversationReady] = useState(false);
  const [earlierCursor, setEarlierCursor] = useState<number | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  // Other panes on the document (the Doc open in another window) write to the
  // same conversation: the sidecar says when it changes, and the pane catches
  // up from the revision it knows (catchUpConversation).
  const conversationRevRef = useRef(0);
  const conversationEpochRef = useRef<number | null>(null);
  /** The key whose saved conversation has been loaded here: catching up starts after that. */
  const syncedKeyRef = useRef<string | null>(null);
  /** Bumped when this pane starts over: a catch-up read before that is dropped. */
  const syncGenerationRef = useRef(0);
  const catchUpStateRef = useRef({ running: false, again: false });
  /** Saves this pane has sent: a catch-up read while one went out may be older than what is here. */
  const ownSavesRef = useRef(0);
  const catchUpConversationRef = useRef<(() => Promise<void>) | null>(null);
  /** This pane's own save or reset made `rev`: with nothing written in between, there is nothing to catch up on. */
  const noteOwnRevision = (rev: number | null) => {
    if (rev !== null && rev === conversationRevRef.current + 1) {
      conversationRevRef.current = rev;
    }
  };
  const conversationSyncRef = useRef<ConversationSync<ChatTurn, AiSuggestion, CardState> | null>(null);
  if (!conversationSyncRef.current) {
    conversationSyncRef.current = new ConversationSync(async (change) => {
      const key = conversationKeyRef.current;
      if (key) {
        ownSavesRef.current += 1;
        noteOwnRevision((await writeConversationToSidecar("", key, change)).rev);
      }
    });
  }

  capabilitiesRef.current = capabilities;
  settingsRef.current = settings;
  turnsRef.current = turns;
  suggestionsRef.current = suggestions;
  attachmentsRef.current = attachments;
  cardsRef.current = cards;
  catalogsRef.current = catalogs;

  useEffect(() => {
    saveSettings(settings);
  }, [settings]);

  const showNotice = useCallback((tone: Notice["tone"], text: string) => {
    setNotice({ tone, text });
  }, []);

  const appendTurn = useCallback((turn: ChatTurn) => {
    setTurns((current) => [...current, turn].slice(-MAX_TURNS));
  }, []);

  const patchTurn = useCallback((id: string, patch: Partial<Extract<ChatTurn, { role: "assistant" }>>) => {
    setTurns((current) => current.map((turn) => (turn.id === id && turn.role === "assistant" ? { ...turn, ...patch } : turn)));
  }, []);

  /* ------------------------------------------------------------------ */
  /* Saved conversation                                                 */
  /* ------------------------------------------------------------------ */

  const conversationState = useCallback((): ConversationState<ChatTurn, AiSuggestion, CardState> => {
    const turnOf = new Map<string, string>();
    for (const turn of turnsRef.current) {
      if (turn.role === "assistant") {
        for (const id of turn.suggestionIds) {
          turnOf.set(id, turn.id);
        }
      }
    }
    return {
      turns: turnsRef.current.map((turn) => ({
        id: turn.id,
        turn,
        // A running reply is saved once it has a sidecar run: a reopened pane picks that run up again.
        persist: !turn.id.startsWith(RESTORED_TURN_PREFIX) && !(turn.role === "assistant" && turn.status === "running" && !turn.runId)
      })),
      suggestions: suggestionsRef.current.map((suggestion) => ({ id: suggestion.id, turnId: turnOf.get(suggestion.id) ?? null, suggestion })),
      cards: suggestionsRef.current.map((suggestion) => {
        const state = cardsRef.current[suggestion.id] ?? DEFAULT_CARD_STATE;
        return { id: suggestion.id, state, pending: !state.outcome };
      })
    };
  }, []);

  useEffect(() => {
    if (conversationReady && conversationKeyRef.current) {
      conversationSyncRef.current?.schedule(conversationState);
    }
  }, [cards, conversationReady, conversationState, suggestions, turns]);

  // Coming back to this window: whatever another window said meanwhile, even if a notice was missed.
  useEffect(() => {
    const catchUp = () => {
      if (document.visibilityState !== "hidden") {
        void catchUpConversationRef.current?.();
      }
    };
    window.addEventListener("focus", catchUp);
    document.addEventListener("visibilitychange", catchUp);
    return () => {
      window.removeEventListener("focus", catchUp);
      document.removeEventListener("visibilitychange", catchUp);
    };
  }, []);

  // A closed pane saves nothing more: a run of its that ends later must not write over what other panes show.
  useEffect(() => {
    const sync = conversationSyncRef.current;
    sync?.revive();
    return () => sync?.dispose();
  }, []);

  /** Restored cards keep their decision; where they match is worked out again against today's text. */
  const restoredCard = (state: CardState | undefined): CardState => ({ ...DEFAULT_CARD_STATE, outcome: state?.outcome ?? null, detail: state?.detail ?? null, revisions: state?.revisions ?? null });

  /** Bring a saved page into the pane: its turns before the ones shown, its suggestions and cards where not already here. */
  const mergeConversationPage = useCallback((page: Awaited<ReturnType<typeof fetchConversationFromSidecar<ChatTurn, AiSuggestion, CardState>>>, placement: "restore" | "earlier") => {
    const sync = conversationSyncRef.current!;
    const known = new Set(turnsRef.current.map((turn) => turn.id));
    const restoredTurns = page.turns
      .map((entry) => entry.turn)
      .filter((turn) => !known.has(turn.id))
      .map((turn): ChatTurn => (turn.role === "assistant" && turn.status === "running" && !turn.runId ? { ...turn, status: "error", progress: null, text: turn.text || "Interrupted — the pane was closed while this ran." } : turn));
    const haveSuggestion = new Set(suggestionsRef.current.map((suggestion) => suggestion.id));
    const restoredSuggestions = page.suggestions.map((entry) => entry.suggestion).filter((suggestion) => !haveSuggestion.has(suggestion.id));
    const restoredCards: Record<string, CardState> = {};
    for (const suggestion of restoredSuggestions) {
      restoredCards[suggestion.id] = restoredCard(page.cards[suggestion.id]);
    }
    // Pending suggestions staged on turns that are not shown yet still need their cards.
    const shownIds = new Set([...turnsRef.current, ...restoredTurns].flatMap((turn) => (turn.role === "assistant" ? turn.suggestionIds : [])));
    const orphans = placement === "restore" ? restoredSuggestions.filter((suggestion) => !restoredCards[suggestion.id].outcome && !shownIds.has(suggestion.id)) : [];
    const now = new Date().toISOString();
    const lead: ChatTurn[] = orphans.length
      ? [{ id: `${RESTORED_TURN_PREFIX}pending`, role: "assistant", at: now, text: `Still pending from earlier in this conversation (${orphans.length}).`, status: "done", engine: describeProposers(orphans), suggestionIds: orphans.map((suggestion) => suggestion.id), progress: null, origin: "session", activity: [] }]
      : [];
    const note: ChatTurn[] = placement === "restore" && restoredTurns.length
      ? [{ id: `${RESTORED_TURN_PREFIX}note`, role: "system", at: now, text: `Conversation restored — ${restoredTurns.length} turn${restoredTurns.length === 1 ? "" : "s"}${page.before ? " shown; earlier ones load as you scroll up" : ""}. Follow-ups continue it.`, tone: "info" }]
      : [];
    if (restoredTurns.length || lead.length) {
      // A card shown up front as "still pending" moves back to its own turn once that turn is loaded.
      const nowShown = new Set(restoredTurns.flatMap((turn) => (turn.role === "assistant" ? turn.suggestionIds : [])));
      setTurns((current) => [
        ...lead,
        ...restoredTurns,
        ...note,
        ...current.flatMap((turn): ChatTurn[] => {
          if (turn.id !== `${RESTORED_TURN_PREFIX}pending` || turn.role !== "assistant") {
            return [turn];
          }
          const remaining = turn.suggestionIds.filter((id) => !nowShown.has(id));
          return remaining.length ? [{ ...turn, suggestionIds: remaining, text: `Still pending from earlier in this conversation (${remaining.length}).` }] : [];
        })
      ]);
    }
    if (restoredSuggestions.length) {
      setSuggestions((current) => [...restoredSuggestions, ...current]);
      setCards((current) => ({ ...restoredCards, ...current }));
    }
    // Replies still running on the sidecar (the pane was refreshed or closed mid-run): pick them up.
    const unfinished = restoredTurns.filter((turn): turn is Extract<ChatTurn, { role: "assistant" }> => turn.role === "assistant" && turn.status === "running" && !!turn.runId);
    if (unfinished.length) {
      void (async () => {
        // Each picked up at once: several agents may have been running.
        await Promise.all(unfinished.map((turn) => resumeRunRef.current?.(turn)));
      })();
    }
    sync.markSaved({
      turns: page.turns.map((entry) => ({ id: entry.id, turn: entry.turn, persist: true })).concat(restoredTurns.map((turn) => ({ id: turn.id, turn, persist: true }))),
      suggestions: restoredSuggestions.map((suggestion) => ({ id: suggestion.id, turnId: null, suggestion })),
      cards: Object.entries(restoredCards).map(([id, state]) => ({ id, state, pending: !state.outcome }))
    });
    setEarlierCursor(page.before);
  }, []);

  /**
   * Bring in what another pane on this document wrote since this one last
   * looked: new turns at the end, newer versions of turns, suggestions and
   * card decisions, and the CLI sessions to resume. What this pane changed and
   * has not saved yet stays as it is here (it is saved next), and so do the
   * replies its runs are producing. A reply another window is still running is
   * followed here: its progress, Stop, and messages into it work as for this
   * pane's own. A new conversation started there starts over here too.
   */
  const mergeConversationChanges = useCallback((changes: StoredConversationChanges<ChatTurn, AiSuggestion, CardState>) => {
    const sync = conversationSyncRef.current!;
    const label = snapshotRef.current?.documentName ?? documentIdentityRef.current?.documentName ?? "untitled";
    for (const sessionKey of Object.keys(agentSessionsRef.current)) {
      if (sessionKey.endsWith(`:${label}`) && !(sessionKey.slice(0, -label.length - 1) in changes.sessions)) {
        delete agentSessionsRef.current[sessionKey];
      }
    }
    for (const [provider, sessionId] of Object.entries(changes.sessions)) {
      agentSessionsRef.current[`${provider}:${label}`] = sessionId;
    }
    const startedOver = conversationEpochRef.current !== null && changes.epoch > conversationEpochRef.current;
    conversationEpochRef.current = changes.epoch;
    const ownReplies = new Set([...runsRef.current.values()].map((run) => run.turnId));
    const shown = new Map((startedOver ? turnsRef.current.filter((turn) => ownReplies.has(turn.id)) : turnsRef.current).map((turn) => [turn.id, turn]));
    const replaced = new Map<string, ChatTurn>();
    const added: ChatTurn[] = [];
    for (const { id, turn } of changes.turns) {
      const local = shown.get(id);
      if (ownReplies.has(id)) {
        continue;
      }
      if (!local) {
        added.push(turn);
      } else if (!sync.unsaved("turns", id, local) && JSON.stringify(local) !== JSON.stringify(turn)) {
        replaced.set(id, turn);
      }
    }
    if (startedOver || replaced.size || added.length) {
      sync.markSaved({ turns: [...replaced.values(), ...added].map((turn) => ({ id: turn.id, turn, persist: true })) });
      const note: ChatTurn = { id: turnId(), role: "system", at: new Date().toISOString(), text: "A new conversation was started in another window — earlier turns are no longer sent to the AI.", tone: "info" };
      setTurns((current) => {
        const base = startedOver ? [note, ...current.filter((turn) => ownReplies.has(turn.id))] : current;
        const present = new Set(base.map((turn) => turn.id));
        return [...base.map((turn) => replaced.get(turn.id) ?? turn), ...added.filter((turn) => !present.has(turn.id))].slice(-MAX_TURNS);
      });
    }
    const local = new Map(suggestionsRef.current.map((suggestion) => [suggestion.id, suggestion]));
    const newSuggestions: AiSuggestion[] = [];
    const changedSuggestions = new Map<string, AiSuggestion>();
    for (const { id, suggestion } of changes.suggestions) {
      const mine = local.get(id);
      if (!mine) {
        newSuggestions.push(suggestion);
      } else if (!sync.unsaved("suggestions", id, mine) && JSON.stringify(mine) !== JSON.stringify(suggestion)) {
        changedSuggestions.set(id, suggestion);
      }
    }
    const cardUpdates: Record<string, CardState> = {};
    for (const suggestion of newSuggestions) {
      cardUpdates[suggestion.id] = restoredCard(changes.cards[suggestion.id]);
    }
    for (const [id, remote] of Object.entries(changes.cards)) {
      const mine = cardsRef.current[id];
      if (!local.has(id) || !mine || sync.unsaved("cards", id, mine)) {
        continue;
      }
      // The decision travels; where the card matches is this pane's own reading of the document.
      const decided = restoredCard(remote);
      if (mine.outcome !== decided.outcome || mine.detail !== decided.detail || JSON.stringify(mine.revisions ?? null) !== JSON.stringify(decided.revisions ?? null)) {
        cardUpdates[id] = { ...mine, outcome: decided.outcome, detail: decided.detail, revisions: decided.revisions };
      }
    }
    if (newSuggestions.length || changedSuggestions.size) {
      sync.markSaved({ suggestions: [...newSuggestions, ...changedSuggestions.values()].map((suggestion) => ({ id: suggestion.id, turnId: null, suggestion })) });
      setSuggestions((current) => {
        const present = new Set(current.map((suggestion) => suggestion.id));
        return [...current.map((suggestion) => changedSuggestions.get(suggestion.id) ?? suggestion), ...newSuggestions.filter((suggestion) => !present.has(suggestion.id))];
      });
    }
    if (Object.keys(cardUpdates).length) {
      sync.markSaved({ cards: Object.entries(cardUpdates).map(([id, state]) => ({ id, state, pending: !state.outcome })) });
      setCards((current) => ({ ...current, ...cardUpdates }));
    }
    for (const turn of [...added, ...replaced.values()]) {
      if (turn.role === "assistant" && turn.status === "running" && turn.runId && !runsRef.current.has(turn.runId)) {
        void resumeRunRef.current?.(turn, { following: true });
      }
    }
  }, []);

  /** Catch up with the saved conversation (another pane wrote to it); one at a time, again if asked meanwhile. */
  const catchUpConversation = useCallback(async () => {
    const state = catchUpStateRef.current;
    if (state.running) {
      state.again = true;
      return;
    }
    state.running = true;
    try {
      do {
        state.again = false;
        const key = conversationKeyRef.current;
        if (!key || syncedKeyRef.current !== key) {
          return;
        }
        const generation = syncGenerationRef.current;
        // What this pane changed goes first, so what comes back is everything else.
        await conversationSyncRef.current?.flush();
        const saves = ownSavesRef.current;
        const changes = await fetchConversationChangesFromSidecar<ChatTurn, AiSuggestion, CardState>("", key, conversationRevRef.current);
        if (conversationKeyRef.current !== key || generation !== syncGenerationRef.current || saves !== ownSavesRef.current || (conversationEpochRef.current !== null && changes.epoch < conversationEpochRef.current)) {
          // Read before this pane saved something newer, started over, or moved on: read again.
          state.again = true;
          continue;
        }
        mergeConversationChanges(changes);
        conversationRevRef.current = Math.max(conversationRevRef.current, changes.rev);
      } while (state.again);
    } catch {
      // The next change, reconnect or focus catches up.
    } finally {
      state.running = false;
    }
  }, [mergeConversationChanges]);
  catchUpConversationRef.current = catchUpConversation;

  const loadEarlierTurns = useCallback(async () => {
    const key = conversationKeyRef.current;
    if (!key || earlierCursor === null || loadingEarlier) {
      return;
    }
    setLoadingEarlier(true);
    try {
      mergeConversationPage(await fetchConversationFromSidecar<ChatTurn, AiSuggestion, CardState>("", key, { before: earlierCursor, limit: CONVERSATION_PAGE_TURNS }), "earlier");
    } catch (error) {
      setNotice({ tone: "error", text: `Could not load earlier turns: ${errorMessage(error)}` });
    } finally {
      setLoadingEarlier(false);
    }
  }, [earlierCursor, loadingEarlier, mergeConversationPage]);

  /** Mirror turns into the shared session chat; returns false when there is no session yet. */
  const mirrorChat = useCallback((messages: WriterChatMessage[]): boolean => {
    if (!settingsRef.current.mirrorChat || !sessionIdRef.current) {
      return false;
    }
    void appendSessionChat(messages, sessionIdRef.current).catch(() => undefined);
    return true;
  }, []);

  /* ------------------------------------------------------------------ */
  /* Word reads                                                         */
  /* ------------------------------------------------------------------ */

  const refreshFocus = useCallback(async (snap: WordDocumentSnapshot | null = snapshotRef.current, options: { viewport?: boolean } = {}): Promise<WordFocusState | null> => {
    if (!snap || focusInFlightRef.current || !capabilitiesRef.current.host) {
      return focusRef.current;
    }
    focusInFlightRef.current = true;
    try {
      const next = await readFocus(snap, capabilitiesRef.current, focusRef.current, { viewport: options.viewport ?? false });
      focusRef.current = next;
      setFocus(next);
      const nextTrail = updateFocusTrail(trailRef.current, next, snap);
      if (nextTrail !== trailRef.current) {
        trailRef.current = nextTrail;
        setTrail(nextTrail);
      }
      return next;
    } catch (error) {
      setHostDetail(errorMessage(error));
      return focusRef.current;
    } finally {
      focusInFlightRef.current = false;
    }
  }, []);

  /**
   * Re-read the document. `full` (requests, Re-sync) reads every paragraph's
   * emphasis afresh; background refreshes reuse what is cached for unchanged
   * paragraphs, which keeps them cheap enough not to be felt in Word.
   */
  const refreshSnapshot = useCallback(async (options: { full?: boolean } = {}): Promise<WordDocumentSnapshot | null> => {
    if (!capabilitiesRef.current.host) {
      return null;
    }
    if (snapshotInFlightRef.current) {
      if (!options.full) {
        return snapshotInFlightRef.current;
      }
      await snapshotInFlightRef.current;
    }
    const task = (async () => {
      try {
        const next = await readDocumentSnapshot(capabilitiesRef.current, { emphasis: options.full ? "full" : "cached" });
        snapshotRef.current = next;
        setSnapshot(next);
        readErrorRef.current = null;
        setReadError(null);
        await refreshFocus(next);
        return next;
      } catch (error) {
        const reason = errorMessage(error);
        setHostDetail(reason);
        // Shown in the pane until a read succeeds: this is usually not a passing problem.
        readErrorRef.current = reason;
        setReadError(reason);
        if (!snapshotRef.current) {
          // The conversation is still this document's, so it can be saved and restored.
          void readDocumentIdentity().then((identity) => setDocumentIdentity(identity)).catch(() => undefined);
        }
        return snapshotRef.current;
      } finally {
        snapshotInFlightRef.current = null;
      }
    })();
    snapshotInFlightRef.current = task;
    return task;
  }, [refreshFocus, showNotice]);

  useEffect(() => {
    if (!focus?.stale) {
      return;
    }
    const now = Date.now();
    // Mid-typing the caret's paragraph never matches the snapshot: re-read
    // at the next break, not now.
    if (now - lastStaleRefreshRef.current < SNAPSHOT_STALE_THROTTLE_MS) {
      return;
    }
    lastStaleRefreshRef.current = now;
    snapshotDirtyRef.current = true;
    requestBackgroundSnapshotRef.current();
  }, [focus]);

  /* ------------------------------------------------------------------ */
  /* Boot                                                               */
  /* ------------------------------------------------------------------ */

  useEffect(() => {
    let cancelled = false;
    let unsubscribeSelection: (() => void) | null = null;
    let unsubscribeParagraphs: (() => Promise<void>) | null = null;
    let focusTimer: ReturnType<typeof setTimeout> | null = null;
    let snapshotTimer: ReturnType<typeof setTimeout> | null = null;
    let viewportInterval: ReturnType<typeof setInterval> | null = null;
    let snapshotInterval: ReturnType<typeof setInterval> | null = null;

    const scheduleFocus = () => {
      lastActivityAtRef.current = Date.now();
      if (focusTimer) {
        clearTimeout(focusTimer);
      }
      // Typing moves the caret on every keystroke: wait for the pause.
      const sinceEdit = Date.now() - lastEditAtRef.current;
      const delay = sinceEdit < TYPING_IDLE_MS ? TYPING_IDLE_MS - sinceEdit + FOCUS_DEBOUNCE_MS : FOCUS_DEBOUNCE_MS;
      focusTimer = setTimeout(() => {
        focusTimer = null;
        if (!cancelled) {
          void refreshFocus();
        }
      }, delay);
    };
    // Re-read once the author takes a break; every edit or caret move pushes it back.
    const scheduleBackgroundSnapshot = () => {
      if (snapshotTimer || cancelled) {
        return;
      }
      const wait = Math.max(0, BACKGROUND_IDLE_MS - (Date.now() - lastActivityAtRef.current));
      snapshotTimer = setTimeout(() => {
        snapshotTimer = null;
        if (cancelled || !snapshotDirtyRef.current) {
          return;
        }
        if (Date.now() - lastActivityAtRef.current < BACKGROUND_IDLE_MS || busyRef.current) {
          scheduleBackgroundSnapshot();
          return;
        }
        snapshotDirtyRef.current = false;
        void refreshSnapshot();
      }, wait);
    };
    requestBackgroundSnapshotRef.current = scheduleBackgroundSnapshot;
    const scheduleSnapshot = () => {
      const now = Date.now();
      lastEditAtRef.current = now;
      lastActivityAtRef.current = now;
      snapshotDirtyRef.current = true;
      scheduleBackgroundSnapshot();
    };
    // Turning to the pane is a break: catch up at once.
    const catchUp = () => {
      if (snapshotDirtyRef.current && !busyRef.current && !cancelled) {
        snapshotDirtyRef.current = false;
        void refreshSnapshot();
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("focus", catchUp);
      window.addEventListener("pointerdown", catchUp, true);
    }

    (async () => {
      const boot = await waitForWordHost();
      if (cancelled) {
        return;
      }
      capabilitiesRef.current = boot.capabilities;
      setCapabilities(boot.capabilities);
      setHostDetail(boot.detail);
      if (!boot.ready) {
        setHostStatus("unavailable");
        return;
      }
      setHostStatus("ready");
      if (extensionHostIsOutdated()) {
        showNotice("error", "Writer's Chrome extension is out of date, so recent fixes are not running yet. Close this Writer panel and open it again to update it.");
      }
      await refreshSnapshot({ full: true });
      if (cancelled) {
        return;
      }
      void refreshFocus(snapshotRef.current, { viewport: true });
      unsubscribeSelection = subscribeSelectionChanges(scheduleFocus);
      unsubscribeParagraphs = await subscribeParagraphChanges(scheduleSnapshot, boot.capabilities);
      if (cancelled) {
        void unsubscribeParagraphs?.();
        return;
      }
      viewportInterval = setInterval(() => {
        const typing = Date.now() - lastActivityAtRef.current < BACKGROUND_IDLE_MS;
        if (!typing && !busyRef.current && (typeof document === "undefined" || document.visibilityState === "visible")) {
          void refreshFocus(snapshotRef.current, { viewport: true });
        }
      }, VIEWPORT_POLL_MS);
      if (!unsubscribeParagraphs) {
        snapshotInterval = setInterval(() => {
          if (!busyRef.current && Date.now() - lastActivityAtRef.current >= BACKGROUND_IDLE_MS && (typeof document === "undefined" || document.visibilityState === "visible")) {
            void refreshSnapshot();
          }
        }, SNAPSHOT_POLL_MS);
      }
    })().catch((error) => {
      if (!cancelled) {
        setHostStatus("unavailable");
        setHostDetail(errorMessage(error));
      }
    });

    return () => {
      cancelled = true;
      requestBackgroundSnapshotRef.current = () => undefined;
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", catchUp);
        window.removeEventListener("pointerdown", catchUp, true);
      }
      unsubscribeSelection?.();
      void unsubscribeParagraphs?.();
      if (focusTimer) {
        clearTimeout(focusTimer);
      }
      if (snapshotTimer) {
        clearTimeout(snapshotTimer);
      }
      if (viewportInterval) {
        clearInterval(viewportInterval);
      }
      if (snapshotInterval) {
        clearInterval(snapshotInterval);
      }
    };
  }, [refreshFocus, refreshSnapshot]);

  /* ------------------------------------------------------------------ */
  /* Sidecar health, model catalog, live events                         */
  /* ------------------------------------------------------------------ */

  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      try {
        const next = await fetchHealth();
        if (cancelled) {
          return;
        }
        setHealth(next);
        setSidecarStatus("ok");
        const available = (next.providerStatus ?? []).filter((provider) => provider.available).map((provider) => provider.name);
        setSidecarDetail(available.length ? `Writer sidecar ready · ${available.join(", ")}` : "Writer sidecar ready · no AI CLI found on PATH");
      } catch (error) {
        if (!cancelled) {
          setHealth(null);
          setSidecarStatus("offline");
          setSidecarDetail(errorMessage(error));
        }
      }
    };
    void check();
    const interval = setInterval(() => void check(), HEALTH_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, []);

  const loadCatalog = useCallback(async (refresh: boolean) => {
    setCatalogLoading(true);
    try {
      const response = await fetchModelCatalog(refresh);
      setCatalogs(response.providers);
      if (refresh) {
        const summary = response.providers
          .filter((provider) => provider.available)
          .map((provider) => `${providerName(provider.provider)} ${provider.version ?? ""}: ${provider.models.length} models`)
          .join(" · ");
        showNotice("info", summary ? `Model list refreshed — ${summary}.` : "No AI CLI found to list models from.");
      }
    } catch (error) {
      if (refresh) {
        showNotice("error", `Could not load the model list: ${errorMessage(error)}`);
      }
    } finally {
      setCatalogLoading(false);
    }
  }, [showNotice]);

  useEffect(() => {
    if (sidecarStatus === "ok" && catalogs === null && !catalogLoading) {
      void loadCatalog(false);
    }
  }, [catalogLoading, catalogs, loadCatalog, sidecarStatus]);

  // A CLI upgrade shows up as a new version in health; re-discover the catalog.
  const providerVersions = (health?.providerStatus ?? []).map((provider) => `${provider.name}@${provider.version ?? ""}`).join(",");
  const providerVersionsRef = useRef(providerVersions);
  useEffect(() => {
    if (providerVersions && providerVersionsRef.current && providerVersions !== providerVersionsRef.current && catalogs !== null) {
      void loadCatalog(true);
    }
    providerVersionsRef.current = providerVersions;
  }, [catalogs, loadCatalog, providerVersions]);

  // A CLI that listed no models (agy offline for a moment, a slow start) is
  // asked again until its list arrives: after 30 s, then less often, and
  // whenever the pane comes back into focus. The sidecar keeps an empty list
  // for only 30 s, so each ask lists again.
  const catalogEmpty = Boolean(catalogs?.some((catalog) => catalog.available && !catalog.models.length));
  const emptyCatalogTriesRef = useRef(0);
  useEffect(() => {
    if (!catalogEmpty) {
      emptyCatalogTriesRef.current = 0;
      return;
    }
    if (catalogLoading || sidecarStatus !== "ok") {
      return;
    }
    const delay = Math.min(EMPTY_CATALOG_RETRY_MS * 2 ** emptyCatalogTriesRef.current, EMPTY_CATALOG_RETRY_MAX_MS);
    const timer = setTimeout(() => {
      emptyCatalogTriesRef.current += 1;
      void loadCatalog(false);
    }, delay);
    const onFocus = () => void loadCatalog(false);
    window.addEventListener("focus", onFocus);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [catalogEmpty, catalogLoading, catalogs, loadCatalog, sidecarStatus]);

  const syncSessionSuggestions = useCallback(async (reason: "restore" | "update") => {
    const sessionId = sessionIdRef.current;
    if (!sessionId) {
      return;
    }
    const decisionsAtFetch = decisionsRecordedRef.current;
    let payload: Awaited<ReturnType<typeof fetchSessionSuggestions>>;
    try {
      payload = await fetchSessionSuggestions();
    } catch {
      return;
    }
    if (payload.sessionId !== sessionId) {
      return;
    }
    const local = suggestionsRef.current;
    const localIds = new Set(local.map((suggestion) => suggestion.id));
    const incoming = payload.suggestions.filter((suggestion) => suggestion.status === "pending" && !localIds.has(suggestion.id));
    // A reply fetched before this pane's latest decision landed says nothing about what others decided.
    const decidedElsewhere = decisionsAtFetch !== decisionsRecordedRef.current ? [] : payload.suggestions.filter((suggestion) => suggestion.status !== "pending" && localIds.has(suggestion.id) && !cardsRef.current[suggestion.id]?.outcome);
    if (incoming.length) {
      setSuggestions((current) => [...current, ...incoming]);
      setActiveId((current) => current ?? incoming[0].id);
      appendTurn({
        id: turnId(),
        role: "assistant",
        at: new Date().toISOString(),
        text: reason === "restore"
          ? `Restored ${incoming.length} pending suggestion${incoming.length === 1 ? "" : "s"} from the Writer session.`
          : `${describeProposers(incoming)} staged ${incoming.length} suggestion${incoming.length === 1 ? "" : "s"} in the Writer session.`,
        status: "done",
        engine: describeProposers(incoming),
        suggestionIds: incoming.map((suggestion) => suggestion.id),
        progress: null,
        origin: "session",
        activity: []
      });
    }
    if (decidedElsewhere.length) {
      setCards((current) => {
        const next = { ...current };
        for (const suggestion of decidedElsewhere) {
          next[suggestion.id] = {
            ...(current[suggestion.id] ?? DEFAULT_CARD_STATE),
            outcome: "decided-elsewhere",
            detail: `${suggestion.status}${suggestion.decidedBy ? ` by ${suggestion.decidedBy}` : ""}`
          };
        }
        return next;
      });
    }
  }, [appendTurn]);

  useEffect(() => {
    return subscribeWriterEvents({
      onSessionUpdated: () => void syncSessionSuggestions("update"),
      onConversationUpdated: (tag, rev) => {
        const key = conversationKeyRef.current;
        if (key && rev > conversationRevRef.current && tag === conversationTag(key)) {
          void catchUpConversationRef.current?.();
        }
      },
      // Back from a dropped connection: what was missed meanwhile.
      onConnection: (connected) => {
        if (connected) {
          void catchUpConversationRef.current?.();
        }
      },
      onAiProgress: (incoming, runs) => {
        // Runs are independent (other agents in this pane, other panes and documents):
        // each of this pane's runs shows only its own progress, on its own reply.
        for (const run of runsRef.current.values()) {
          const progress = runs.find((entry) => entry.runId === run.runId) ?? (incoming?.runId === run.runId ? incoming : null);
          if (!progress) {
            continue;
          }
          const runningId = run.turnId;
          const text = describeProgress(progress.stage, progress.passIndex, progress.passTotal);
          setTurns((current) => current.map((turn) => {
            if (turn.id !== runningId || turn.role !== "assistant") {
              return turn;
            }
            const last = turn.activity[turn.activity.length - 1];
            const isTool = Boolean(progress.tool) || /^Staging|^Reading|^Searching|^Looking/i.test(text);
            const activity = isTool || !last || last.summary !== text
              ? [...turn.activity, { at: new Date().toISOString(), kind: isTool ? "tool" as const : "status" as const, summary: text }]
              : turn.activity;
            return { ...turn, progress: text, activity, drafts: progress.drafts?.length ? progress.drafts : undefined };
          }));
        }
      }
    });
  }, [patchTurn, syncSessionSuggestions]);

  // Restore this document's conversation once: when the document and the
  // sidecar are both ready. An unsaved document has no key yet; once it is
  // saved, what is in the pane is saved under its new key.
  const documentKey = snapshot?.documentKey ?? documentIdentity?.documentKey ?? null;
  const documentLabel = snapshot?.documentName ?? documentIdentity?.documentName ?? "untitled";
  const documentKnown = Boolean(snapshot || documentIdentity);
  useEffect(() => {
    if (hostStatus !== "ready" || sidecarStatus !== "ok" || !documentKnown) {
      return;
    }
    if (!documentKey) {
      setConversationReady(true);
      return;
    }
    if (conversationKeyRef.current === documentKey) {
      return;
    }
    const firstKey = conversationKeyRef.current === null;
    conversationKeyRef.current = documentKey;
    if (!firstKey || (conversationReady && turnsRef.current.length)) {
      // Saved under a new name (or first saved) mid-conversation: keep what is here, under the new key.
      conversationSyncRef.current?.forget();
      conversationRevRef.current = 0;
      conversationEpochRef.current = null;
      syncedKeyRef.current = documentKey;
      setConversationReady(true);
      conversationSyncRef.current?.schedule(conversationState);
      return;
    }
    // A message sent before this loads stays, after the restored history.
    // Not cancelled by a re-render: the key is set, so nothing would load it again.
    fetchConversationFromSidecar<ChatTurn, AiSuggestion, CardState>("", documentKey, { limit: CONVERSATION_PAGE_TURNS })
      .then((page) => {
        if (conversationKeyRef.current !== documentKey) {
          return;
        }
        for (const [provider, sessionId] of Object.entries(page.sessions)) {
          agentSessionsRef.current[`${provider}:${documentLabel}`] = sessionId;
        }
        conversationRevRef.current = page.rev ?? 0;
        conversationEpochRef.current = page.epoch;
        mergeConversationPage(page, "restore");
      })
      .catch(() => undefined)
      .finally(() => {
        if (conversationKeyRef.current === documentKey) {
          setConversationReady(true);
          syncedKeyRef.current = documentKey;
          // Anything written while it loaded.
          void catchUpConversationRef.current?.();
        }
      });
  }, [conversationReady, conversationState, documentKey, documentKnown, documentLabel, hostStatus, mergeConversationPage, sidecarStatus]);

  /* ------------------------------------------------------------------ */
  /* Share window state with the sidecar                                */
  /* ------------------------------------------------------------------ */

  useEffect(() => {
    if (hostStatus !== "ready" || !snapshot || sidecarStatus !== "ok" || !conversationReady) {
      return;
    }
    if (!settings.shareWithAgents) {
      setSharedWithAgents(false);
      return;
    }
    const timer = setTimeout(() => {
      const hostContext = buildHostContext(snapshot, focus, trailRef.current, capabilities.hostName === "Google Docs" ? "google-docs" : "word-addin");
      const textChanged = lastPushedTextRef.current !== snapshot.bodyText;
      pushWordContext({
        documentName: snapshot.documentName,
        hostContext,
        documentText: textChanged ? snapshot.bodyText : null,
        documentEmphasis: textChanged ? snapshot.emphasis ?? [] : null,
        ...(textChanged && snapshot.tables ? { documentTables: snapshot.tables } : {}),
        ...(snapshot.comments ? { documentComments: snapshot.comments } : {}),
        ...(snapshot.commentsStatus ? { documentCommentsStatus: snapshot.commentsStatus } : {}),
        adopt: true
      }).then((response) => {
        if (textChanged) {
          lastPushedTextRef.current = snapshot.bodyText;
        }
        setSharedWithAgents(response.adopted);
        if (response.adopted && response.sessionId) {
          const first = sessionIdRef.current === null;
          sessionIdRef.current = response.sessionId;
          if (first && response.pendingSuggestions > 0) {
            void syncSessionSuggestions("restore");
          }
        }
      }).catch(() => {
        setSharedWithAgents(false);
      });
    }, CONTEXT_PUSH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [conversationReady, focus, hostStatus, settings.shareWithAgents, sidecarStatus, snapshot, syncSessionSuggestions]);

  /* ------------------------------------------------------------------ */
  /* Ask Writer                                                         */
  /* ------------------------------------------------------------------ */

  const scopeResolution = useMemo(() => (snapshot ? resolveScope(settings.scope, snapshot, focus) : null), [focus, settings.scope, snapshot]);
  const activeCatalog = useMemo(() => catalogs?.find((catalog) => catalog.provider === settings.provider) ?? null, [catalogs, settings.provider]);
  const modelPreference: ModelPreference = settings.models[settings.provider] ?? { model: null, reasoning: null };

  const currentModelOptions = useCallback((): AiModelOptions | null => {
    const preference = settingsRef.current.models[settingsRef.current.provider];
    if (!preference || (!preference.model && !preference.reasoning && !preference.speed)) {
      return null;
    }
    return { model: preference.model, reasoning: preference.reasoning, ...(preference.speed ? { speed: preference.speed } : {}) };
  }, []);

  const engineLabel = useCallback((provider: LocalAiProviderName, modelOptions: AiModelOptions | null): string => {
    const catalog = catalogsRef.current?.find((entry) => entry.provider === provider) ?? null;
    const modelText = modelOptions?.model
      ? catalog?.models.find((model) => model.id === modelOptions.model)?.label ?? modelOptions.model
      : catalog?.defaults.model
        ? `${catalog.models.find((model) => model.id === catalog.defaults.model)?.label ?? catalog.defaults.model} (default)`
        : "default model";
    const levelLabel = (id: string) => catalog?.reasoning?.levels.find((level) => level.id === id)?.label ?? id;
    const reasoningText = modelOptions?.reasoning
      ? levelLabel(modelOptions.reasoning)
      : catalog?.defaults.reasoning
        ? `${levelLabel(catalog.defaults.reasoning)} (default)`
        : null;
    const effectiveModel = modelOptions?.model ?? catalog?.defaults.model ?? null;
    const tiers = catalog?.models.find((model) => model.id === effectiveModel)?.speedTiers ?? null;
    const speedText = modelOptions?.speed
      ? modelOptions.speed === "default" ? "Standard speed" : tiers?.find((tier) => tier.id === modelOptions.speed)?.label ?? modelOptions.speed
      : null;
    return [providerLabel(provider), modelText, reasoningText, speedText].filter(Boolean).join(" · ");
  }, []);

  /** The runs going on now; `steerTarget` when set and still running, else the latest started. */
  const latestRun = (): PaneRun | null => {
    const target = steerTargetRef.current ? runsRef.current.get(steerTargetRef.current) : undefined;
    return target ?? [...runsRef.current.values()].pop() ?? null;
  };

  const setSteerTarget = useCallback((runId: string | null) => {
    steerTargetRef.current = runId;
    setSteerTargetState(runId);
  }, []);

  /**
   * Stop a running reply. The sidecar ends the run and answers with the
   * suggestions it had already proposed, so the wait here goes on for that
   * answer; it gives up only if none comes (an older sidecar, a lost run).
   */
  function stopRun(run: PaneRun): void {
    if (!run.accepted) {
      // Not running on the sidecar yet: nothing to wait for.
      void stopWordRun(run.runId);
      run.controller.abort();
      return;
    }
    if (run.stopping) {
      return;
    }
    run.stopping = true;
    patchTurn(run.turnId, { progress: "Stopping — keeping what it already proposed…" });
    void stopWordRun(run.runId);
    setTimeout(() => {
      if (runsRef.current.get(run.runId) === run) run.controller.abort();
    }, STOP_ANSWER_WAIT_MS);
  }

  /** Stop every running agent in this pane. */
  function stopActiveRun(): void {
    for (const run of [...runsRef.current.values()]) {
      stopRun(run);
    }
  }

  /** Track a run from its start: the pane is running while any run is. */
  const startRun = (run: PaneRun) => {
    runsRef.current.set(run.runId, run);
    setRunCount(runsRef.current.size);
    setRequestState("running");
  };

  /** The queue is empty again, and so is the note that said a message waits there. */
  const clearQueue = () => {
    queuedRef.current = null;
    setQueued(null);
    setNotice((current) => (current?.text === QUEUED_NOTICE ? null : current));
  };

  /** A run ended: what it waited for goes out, and the pane settles once none is left. */
  const finishRun = (run: PaneRun, outcome: RequestState) => {
    if (runsRef.current.get(run.runId) !== run) {
      return;
    }
    runsRef.current.delete(run.runId);
    setRunCount(runsRef.current.size);
    if (steerTargetRef.current === run.runId) {
      steerTargetRef.current = null;
      setSteerTargetState(null);
    }
    if (!runsRef.current.size) {
      setRequestState(outcome);
    }
    const next = queuedRef.current;
    if (next && (!next.afterRunId || next.afterRunId === run.runId || !runsRef.current.has(next.afterRunId))) {
      clearQueue();
      void askRef.current?.({ instruction: next.text, focus: next.focus, selection: next.selection, into: null });
    }
  };

  /** Take a finished run's result into the pane: its suggestions, the reply, the CLI session. */
  const applyRunResponse = useCallback((response: WordLiveSuggestionResponse, run: { turnId: string; provider: LocalAiProviderName; engine: string; sessionKey: string; runId?: string; parallel?: boolean; following?: boolean }): { fresh: AiSuggestion[]; replyText: string } => {
    // The window that started the run sends what it could not deliver; one following it does not send it twice.
    if (response.ai.undeliveredSteers?.length && !run.following) {
      // Sent during the run but no session could take them: they become the next turn, each with the passage it was about.
      const steered = run.runId ? runsRef.current.get(run.runId)?.steered : undefined;
      for (const body of response.ai.undeliveredSteers) {
        const sent = steered?.get(body) ?? { text: body, focus: null, selection: focusRef.current?.selection ?? null };
        queuedRef.current = joinHeldMessages(queuedRef.current, { ...sent, afterRunId: run.runId ?? null });
      }
      setQueued(queuedRef.current);
    }
    sessionIdRef.current = response.session?.id ?? sessionIdRef.current;
    // A parallel agent's CLI session is its own: the document keeps its main thread.
    if (response.ai.agentSessionId && !run.parallel) {
      agentSessionsRef.current[run.sessionKey] = response.ai.agentSessionId;
      if (conversationKeyRef.current) {
        void conversationSyncRef.current?.saveSessions({ [run.provider]: response.ai.agentSessionId });
      }
    }
    setSharedWithAgents(true);
    const fresh = stagedSuggestions(response, providerLabel(run.provider));
    // A revision withdraws the card it replaces (the sidecar did the same in the session).
    for (const suggestion of fresh) {
      const earlier = suggestion.revises ? suggestionsRef.current.find((candidate) => candidate.id === suggestion.revises) : null;
      if (earlier && !cardsRef.current[earlier.id]?.outcome) {
        patchCardRef.current?.(earlier.id, { outcome: "revised", detail: `see ${suggestion.ref ?? "the new suggestion"}`, error: null });
      }
    }
    if (fresh.length) {
      setSuggestions((current) => {
        const ids = new Set(fresh.map((suggestion) => suggestion.id));
        return [...current.filter((suggestion) => !ids.has(suggestion.id)), ...fresh];
      });
      setActiveId(fresh[0].id);
    }
    const text = replyText(response, fresh.length);
    setTurns((current) => current.map((turn) => (turn.id === run.turnId && turn.role === "assistant"
      ? { ...finishedReply(turn, response, fresh), engine: response.ai.modelOptions ? engineLabel(run.provider, response.ai.modelOptions) : run.engine }
      : turn)));
    return { fresh, replyText: text };
  }, [engineLabel]);

  /** Pick up a reply still running on the sidecar, after the pane was refreshed or reopened, or started in another window (following). */
  const resumeRun = useCallback(async (turn: Extract<ChatTurn, { role: "assistant" }>, options: { following?: boolean } = {}): Promise<void> => {
    if (!turn.runId || runsRef.current.has(turn.runId)) {
      return;
    }
    const run: PaneRun = { runId: turn.runId, turnId: turn.id, controller: new AbortController(), stopping: false, accepted: true, sentSelection: null, instruction: "", scope: null, parallel: Boolean(turn.parallel), steered: new Map(), ...(options.following ? { following: true } : {}) };
    startRun(run);
    const provider = (turn.provider as LocalAiProviderName | undefined) ?? settingsRef.current.provider;
    let outcome: RequestState = "idle";
    try {
      const response = await awaitWordRun(turn.runId, { signal: run.controller.signal });
      if (run.controller.signal.aborted) {
        return;
      }
      const label = snapshotRef.current?.documentName ?? documentIdentityRef.current?.documentName ?? "untitled";
      const { fresh } = applyRunResponse(response, { turnId: turn.id, provider, engine: turn.engine, sessionKey: `${provider}:${label}`, runId: run.runId, parallel: run.parallel, following: run.following });
      outcome = fresh.length ? "done" : "empty";
    } catch (error) {
      if (run.controller.signal.aborted || run.stopping) {
        patchTurn(turn.id, { text: "Stopped.", status: "error", progress: null });
      } else {
        patchTurn(turn.id, { text: error instanceof RunGoneError ? "Interrupted — Writer's sidecar restarted while this ran, so the reply was lost. Send the message again." : errorMessage(error), status: "error", progress: null });
        outcome = "error";
      }
    } finally {
      finishRun(run, outcome);
    }
  }, [applyRunResponse, patchTurn]);
  resumeRunRef.current = resumeRun;

  const ask = useCallback(async (overrides: AskOverrides = {}) => {
    const typed = (overrides.instruction ?? instruction).trim();
    if (!typed || hostStatus !== "ready") {
      return;
    }
    const activeFocus = overrides.focus ?? null;
    // Like the Codex and Claude CLIs: a message sent while the AI works goes into
    // the running reply (the one picked with "Add to this", else the latest); if it
    // cannot take it, it is queued. "New agent" (into: null) starts another run instead.
    const into = overrides.into === undefined ? latestRun()?.runId ?? null : overrides.into;
    if (into && runsRef.current.has(into)) {
      if (overrides.instruction === undefined) {
        setInstruction("");
      }
      void steerOrQueue(typed, activeFocus, into, overrides.selection);
      return;
    }
    const others = [...runsRef.current.values()];
    const runId = newAiRunId();
    const controller = new AbortController();
    const assistantTurnId = turnId();
    const run: PaneRun = {
      runId, turnId: assistantTurnId, controller, stopping: false, accepted: false,
      sentSelection: focusRef.current?.selection ?? null, instruction: typed,
      scope: activeFocus ? `${activeFocus.ref ? `${activeFocus.ref} ` : ""}"${activeFocus.title}"` : null,
      parallel: others.length > 0,
      steered: new Map()
    };
    startRun(run);
    setNotice(null);
    const provider = settingsRef.current.provider;
    const modelOptions = currentModelOptions();
    const engine = engineLabel(provider, modelOptions);
    const askedText = typed;
    setInstruction("");
    // Into the chat before anything can fail: what was sent is always on record.
    const userTurn: ChatTurn = { id: turnId(), role: "user", at: new Date().toISOString(), text: askedText, focus: activeFocus ? { ref: activeFocus.ref ?? null, title: activeFocus.title } : null };
    appendTurn(userTurn);
    const replyTurn: ChatTurn = { id: assistantTurnId, role: "assistant", at: new Date().toISOString(), text: "", status: "running", engine, suggestionIds: [], progress: "Reading the document…", origin: "pane", activity: [], runId, provider, ...(run.parallel ? { parallel: true } : {}) };
    appendTurn(replyTurn);
    let reachedAi = false;
    let outcome: RequestState = "idle";
    try {
      const snap = (await refreshSnapshot({ full: true })) ?? snapshotRef.current;
      if (!snap) {
        throw new Error(`Not sent — Writer couldn't read the document. ${readErrorRef.current ?? "Try again in a moment."}`);
      }
      if (!snap.bodyText.trim()) {
        throw new Error("Not sent — the document is empty. Type something first.");
      }
      // A queued message goes with the passage it was written about, found in the document as it reads now.
      const currentFocus = overrides.selection === undefined ? focusRef.current : focusOnPassage(focusRef.current, anchorSelection(overrides.selection, snap.bodyText), snap);
      run.sentSelection = currentFocus?.selection ?? null;
      const resolved = resolveScope(settingsRef.current.scope, snap, currentFocus);
      // What the other agents are told this one is working on.
      run.scope = run.scope ?? (resolved.selection?.text ? clipText(resolved.selection.text, 200) : resolved.label);
      const hostContext = buildHostContext(snap, currentFocus, trailRef.current);
      const documentImages = await syncDocumentImages(snap);
      if (uploadsRef.current.size) {
        await Promise.allSettled([...uploadsRef.current]);
      }
      const sessionKey = `${provider}:${snap.documentName ?? "untitled"}`;
      // A parallel agent starts its own CLI session: two runs cannot resume one thread at once.
      const agentSessionId = run.parallel ? null : agentSessionsRef.current[sessionKey] ?? null;
      const parallelWork = others.filter((other) => runsRef.current.has(other.runId)).map((other) => ({ instruction: other.instruction, scope: other.scope }));
      // This message goes as the instruction, so the digest is only what came before it.
      const conversation = buildConversationDigest(turnsRef.current.filter((turn) => turn.id !== userTurn.id && turn.id !== assistantTurnId), suggestionsRef.current, cardsRef.current);
      const request: WordLiveSuggestionRequest = {
        provider,
        runId,
        instruction: askedText,
        mode: resolved.mode,
        documentText: snap.bodyText,
        documentEmphasis: snap.emphasis ?? [],
        ...(snap.comments ? { documentComments: snap.comments } : {}),
        ...(snap.commentsStatus ? { documentCommentsStatus: snap.commentsStatus } : {}),
        selection: resolved.selection ?? currentFocus?.selection ?? null,
        documentName: snap.documentName,
        requestedBy: settingsRef.current.requesterName.trim() || (capabilities.hostName ?? "Word"),
        toolAccess: settingsRef.current.toolAccess,
        ...(settingsRef.current.parallelDrafts > 1 ? { parallelDrafts: settingsRef.current.parallelDrafts } : {}),
        writingStyle: settingsRef.current.writingStyle,
        ...(documentImages.length ? { documentImages } : {}),
        ...(snap.tables?.length ? { documentTables: snap.tables } : {}),
        hostContext,
        ...(modelOptions ? { modelOptions } : {}),
        ...(attachmentsRef.current.length ? { attachments: attachmentsRef.current } : {}),
        ...(agentSessionId ? { agentSessionId } : {}),
        ...(conversation.length ? { conversation } : {}),
        ...(parallelWork.length ? { parallelWork } : {}),
        ...(activeFocus ? { focus: activeFocus } : {})
      };
      const sent = summarizeSent(request, resolved.label, snap, currentFocus, hostContext.recentFocus.length, hostContext.outline.length, engine);
      setTurns((current) => current.map((turn) => (turn.id === userTurn.id && turn.role === "user" ? { ...turn, sent } : turn)));
      patchTurn(assistantTurnId, { progress: `Asking ${engine} · ${resolved.label}` });
      const userMessage: WriterChatMessage = { id: userTurn.id, role: "user", content: `${activeFocus ? `[About ${activeFocus.ref ? `${activeFocus.ref} ` : ""}"${activeFocus.title}"] ` : ""}${askedText}\n\n[${hostLabel()} pane sent ${sent.scopeLabel} · ${sent.engine}]`, author: request.requestedBy ?? "Word", createdAt: userTurn.at };
      const userMirrored = mirrorChat([userMessage]);

      // The sidecar saves this exchange and its reply itself, so a refresh or a
      // closed pane mid-run loses nothing (the pane picks the run up on reopen).
      const key = conversationKeyRef.current;
      if (key) {
        await conversationSyncRef.current?.flush();
      }
      const record: AiRunRecord | undefined = key
        ? { key, userTurn: { ...userTurn, sent }, replyTurn: { ...replyTurn, progress: null }, proposedBy: providerLabel(provider), ...(run.parallel ? { parallel: true } : {}) }
        : undefined;
      reachedAi = true;
      const response = await requestWordSuggestions({ ...request, ...(record ? { record } : {}) }, { signal: controller.signal, onAccepted: () => { run.accepted = true; } });
      if (controller.signal.aborted) {
        return;
      }
      lastPushedTextRef.current = snap.bodyText;
      const { fresh, replyText } = applyRunResponse(response, { turnId: assistantTurnId, provider, engine, sessionKey, runId, parallel: run.parallel });
      outcome = fresh.length ? "done" : "empty";
      const assistantMessage: WriterChatMessage = { id: assistantTurnId, role: "assistant", content: replyText, author: engine, createdAt: new Date().toISOString() };
      // The first request creates the session, so the author's turn may not have had one to land in yet.
      mirrorChat(userMirrored ? [assistantMessage] : [userMessage, assistantMessage]);
    } catch (error) {
      if (controller.signal.aborted || run.stopping) {
        patchTurn(assistantTurnId, { text: "Stopped.", status: "error", progress: null });
        outcome = "idle";
      } else {
        patchTurn(assistantTurnId, { text: errorMessage(error), status: "error", progress: null });
        outcome = "error";
        if (!reachedAi) {
          // Never reached the AI: ready to send again once the problem is fixed.
          setInstruction((current) => current || askedText);
        }
      }
    } finally {
      finishRun(run, outcome);
    }
  }, [appendTurn, applyRunResponse, currentModelOptions, engineLabel, hostStatus, instruction, mirrorChat, patchTurn, refreshSnapshot]);

  askRef.current = ask;

  /** Hold a message for after a run (in the same thread), with the passage selected when it was written. */
  const queueMessage = useCallback((text: string, focus: AiRequestFocus | null, selection: SelectionContext | null, afterRunId: string | null) => {
    queuedRef.current = joinHeldMessages(queuedRef.current, { text, focus, selection, afterRunId });
    setQueued(queuedRef.current);
  }, []);

  /** Deliver a message, written about `selection`, into a running reply; true when the AI took it. */
  const steerRunning = useCallback(async (text: string, focus: AiRequestFocus | null, runId: string, selection: SelectionContext | null): Promise<boolean> => {
    const run = runsRef.current.get(runId);
    if (!run) {
      return false;
    }
    const body = steerMessageBody(text, focus, selection, run.sentSelection);
    const result = await steerRun(runId, body);
    if (!result.ok || runsRef.current.get(runId) !== run) {
      return false;
    }
    run.steered.set(body, { text, focus, selection });
    const excerpt = selectionExcerpt(selection);
    appendTurn({ id: turnId(), role: "user", at: new Date().toISOString(), text, steered: true, ...(runsRef.current.size > 1 ? { steeredInto: run.turnId } : {}), focus: focus ? { ref: focus.ref ?? null, title: focus.title } : null, ...(excerpt ? { selectionExcerpt: excerpt } : {}) });
    return true;
  }, [appendTurn]);

  /** The selection as it is now (the selection-changed event may not have landed yet). */
  const readSelectionNow = useCallback(async () => (await refreshFocus())?.selection ?? null, [refreshFocus]);

  const steerOrQueue = useCallback(async (text: string, focus: AiRequestFocus | null, runId: string, written?: SelectionContext | null) => {
    // The message is about what is selected as it is written, whenever it goes out.
    const selection = written !== undefined ? written : await readSelectionNow();
    if (await steerRunning(text, focus, runId, selection)) {
      return;
    }
    if (runsRef.current.has(runId)) {
      queueMessage(text, focus, selection, runId);
      setNotice({ tone: "info", text: QUEUED_NOTICE });
    } else {
      void askRef.current?.({ instruction: text, focus, selection, into: null });
    }
  }, [queueMessage, readSelectionNow, steerRunning]);

  /** Typed while a request runs: hold it for after that run instead of sending it into it. */
  const queueTyped = useCallback(async () => {
    const typed = instruction.trim();
    if (!typed) {
      return;
    }
    setInstruction("");
    const run = latestRun();
    if (!run) {
      void askRef.current?.({ instruction: typed });
      return;
    }
    const selection = await readSelectionNow();
    if (runsRef.current.has(run.runId)) {
      queueMessage(typed, null, selection, run.runId);
    } else {
      void askRef.current?.({ instruction: typed, selection, into: null });
    }
  }, [instruction, queueMessage, readSelectionNow]);

  /** Start another agent alongside the running ones, on what is typed now. */
  const askNewAgent = useCallback(() => {
    void askRef.current?.({ into: null });
  }, []);

  /** The queued message, now: into the run it waits for when it can take it, else stop that run and send it. */
  const sendQueuedNow = useCallback(async () => {
    const next = queuedRef.current;
    if (!next) {
      return;
    }
    const waitingFor = next.afterRunId ? runsRef.current.get(next.afterRunId) : undefined;
    if (waitingFor) {
      if (await steerRunning(next.text, next.focus, waitingFor.runId, next.selection)) {
        if (queuedRef.current === next) {
          clearQueue();
        }
        return;
      }
      stopRun(waitingFor);
      return;
    }
    queuedRef.current = null;
    setQueued(null);
    void ask({ instruction: next.text, focus: next.focus, selection: next.selection, into: null });
  }, [ask, steerRunning]);

  /** The queued message, now, as another agent: the run it waits for keeps going. */
  const sendQueuedInParallel = useCallback(() => {
    const next = queuedRef.current;
    if (!next) {
      return;
    }
    clearQueue();
    void ask({ instruction: next.text, focus: next.focus, selection: next.selection, into: null });
  }, [ask]);

  const cancelQueued = useCallback(() => {
    clearQueue();
  }, []);

  /** "Stop" on one running reply. */
  const stopTurn = useCallback((turnId: string) => {
    const run = [...runsRef.current.values()].find((entry) => entry.turnId === turnId);
    if (run) {
      stopRun(run);
    }
  }, []);

  /** "Add to this" on one running reply: the next message goes into it (again to undo). */
  const steerIntoTurn = useCallback((turnId: string) => {
    const run = [...runsRef.current.values()].find((entry) => entry.turnId === turnId);
    setSteerTarget(run && steerTargetRef.current !== run.runId ? run.runId : null);
  }, [setSteerTarget]);

  const stop = useCallback(() => {
    stopActiveRun();
  }, []);

  /* ------------------------------------------------------------------ */
  /* Suggestion actions                                                 */
  /* ------------------------------------------------------------------ */

  const cardState = useCallback((suggestion: AiSuggestion): CardState => cards[suggestion.id] ?? DEFAULT_CARD_STATE, [cards]);
  const suggestionById = useCallback((id: string): AiSuggestion | null => suggestions.find((suggestion) => suggestion.id === id) ?? null, [suggestions]);

  const patchCard = useCallback((id: string, patch: Partial<CardState>) => {
    setCards((current) => ({ ...current, [id]: { ...(current[id] ?? DEFAULT_CARD_STATE), ...patch } }));
  }, []);
  patchCardRef.current = patchCard;

  const runBusy = useCallback(async (label: string, action: () => Promise<void>) => {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    setBusyLabel(label);
    try {
      await action();
    } finally {
      busyRef.current = false;
      setBusyLabel(null);
    }
  }, []);

  const preferredOffset = useCallback((suggestion: AiSuggestion, snap: WordDocumentSnapshot): number | null => {
    if (suggestion.range && Number.isFinite(suggestion.range.from)) {
      return suggestion.range.from;
    }
    const first = snap.bodyText.indexOf(suggestion.original);
    if (first >= 0 && snap.bodyText.indexOf(suggestion.original, first + 1) < 0) {
      return first;
    }
    if (suggestion.anchor && Number.isFinite(suggestion.anchor.offset)) {
      return suggestion.anchor.offset;
    }
    return focusRef.current?.cursorOffset ?? null;
  }, []);

  // Each card's paragraph as the document reads now, worked out again only when the document is re-read.
  const previewCacheRef = useRef<{ snapshot: WordDocumentSnapshot | null; previews: Map<string, ParagraphPreview | null> }>({ snapshot: null, previews: new Map() });
  const paragraphPreview = useCallback((suggestion: AiSuggestion): ParagraphPreview | null => {
    if (!snapshot) {
      return null;
    }
    const cache = previewCacheRef.current;
    if (cache.snapshot !== snapshot) {
      previewCacheRef.current = { snapshot, previews: new Map() };
    }
    const state = cards[suggestion.id] ?? DEFAULT_CARD_STATE;
    const key = `${suggestion.id}|${state.matchIndex}|${state.matches}|${suggestion.original}`;
    const previews = previewCacheRef.current.previews;
    if (!previews.has(key)) {
      previews.set(key, bodyParagraphPreview(snapshot, suggestion, state, preferredOffset(suggestion, snapshot)));
    }
    return previews.get(key) ?? null;
  }, [cards, preferredOffset, snapshot]);

  /**
   * The document's pictures, as files the sidecar can hand to the AI. Bytes
   * are read from Word and uploaded once per picture (keyed by index, size,
   * alt text, and caption) and reused across requests.
   */
  const syncDocumentImages = useCallback(async (snap: WordDocumentSnapshot): Promise<AiDocumentImage[]> => {
    const pictures = (snap.pictures ?? []).slice(0, AI_DOCUMENT_IMAGE_LIMIT);
    const images: AiDocumentImage[] = [];
    for (const picture of pictures) {
      const key = `${picture.index}|${picture.width ?? ""}x${picture.height ?? ""}|${picture.altText ?? ""}|${picture.paragraphText.slice(0, 80)}`;
      const cached = imageUploadsRef.current.get(key);
      if (cached) {
        images.push({ ...cached, index: picture.index });
        continue;
      }
      try {
        const { base64 } = await readInlinePictureBase64(picture.index);
        const blob = base64ToBlob(base64);
        if (!blob) {
          continue;
        }
        const uploaded = await uploadDocumentImage(blob, {
          index: picture.index,
          width: picture.width,
          height: picture.height,
          altText: picture.altText,
          context: picture.paragraphText || null,
          paragraphIndex: picture.paragraphIndex,
          label: `image-${picture.index + 1}`
        });
        imageUploadsRef.current.set(key, uploaded);
        images.push(uploaded);
      } catch {
        // A picture Word cannot export (or the sidecar rejects) is simply left out.
      }
    }
    return images;
  }, []);

  const ensureMatches = useCallback(async (suggestion: AiSuggestion, snap: WordDocumentSnapshot, force = false): Promise<CardState> => {
    const existing = cardsRef.current[suggestion.id] ?? DEFAULT_CARD_STATE;
    if ((suggestion.kind === "image" && !isFigureInsert(suggestion)) || (suggestion.kind === "table" && suggestion.table?.action !== "insert")) {
      const next: CardState = { ...existing, matchIndex: 0, matches: 1, heading: null, paragraphIndex: null, error: null };
      patchCard(suggestion.id, next);
      return next;
    }
    if (existing.matches !== null && !force) {
      return existing;
    }
    const found = await findSuggestionMatches(snap, suggestion);
    const matchIndex = chooseMatchIndex(found.matches, preferredOffset(suggestion, snap), suggestion.anchor ?? null);
    const match = found.matches[matchIndex] ?? null;
    const heading = match && match.paragraphIndex !== null ? nearestHeading(snap.paragraphs, match.paragraphIndex) : null;
    const next: CardState = {
      ...existing,
      matchIndex,
      matches: found.matches.length,
      heading: heading ? excerpt(heading.text, 60) : null,
      paragraphIndex: match?.paragraphIndex ?? null,
      error: found.matches.length ? null : "The document no longer contains this text — the passage may have changed."
    };
    patchCard(suggestion.id, next);
    return next;
  }, [patchCard, preferredOffset]);

  const locate = useCallback((suggestion: AiSuggestion) => {
    setActiveId(suggestion.id);
    const snap = snapshotRef.current;
    if (!snap || hostStatus !== "ready") {
      return;
    }
    if (isFigureInsert(suggestion) && cardsRef.current[suggestion.id]?.outcome === "applied") {
      // The new figure sits right after its anchor; its caption is the nearest findable text.
      const caption = suggestion.image?.caption?.trim();
      void runBusy("Locating in the document…", async () => {
        try {
          const latest = (await refreshSnapshot()) ?? snap;
          await locateSuggestion(latest, { original: caption || suggestion.original }, 0);
          patchCard(suggestion.id, { error: null });
        } catch (error) {
          patchCard(suggestion.id, { error: errorMessage(error) });
        }
      });
      return;
    }
    if (suggestion.kind === "image" && suggestion.image && !isFigureInsert(suggestion)) {
      const index = suggestion.image.index;
      if (index === null || (suggestion.image.action === "delete" && cardsRef.current[suggestion.id]?.outcome === "applied")) {
        return;
      }
      void runBusy("Locating in the document…", async () => {
        try {
          await selectInlinePicture(index);
          patchCard(suggestion.id, { error: null });
        } catch (error) {
          patchCard(suggestion.id, { error: errorMessage(error) });
        }
      });
      return;
    }
    const edit = suggestion.kind === "table" ? suggestion.table : null;
    const applied = cardsRef.current[suggestion.id]?.outcome === "applied";
    if (edit && applied && edit.action === "delete") {
      return;
    }
    if (edit && (edit.action !== "insert" || applied)) {
      // The table as it is now: the staged grid, or the new one once applied.
      const grid = applied ? edit.rows : edit.before;
      void runBusy("Locating in the document…", async () => {
        try {
          const latest = (await refreshSnapshot()) ?? snap;
          const index = grid ? findEditTarget(latest.tables ?? [], { index: edit.index, before: grid }) : null;
          if (index === null) {
            throw new Error("This table is no longer in the document as proposed — it may have been edited or removed.");
          }
          await selectTable(latest, index);
          patchCard(suggestion.id, { error: null });
        } catch (error) {
          patchCard(suggestion.id, { error: errorMessage(error) });
        }
      });
      return;
    }
    if (cardsRef.current[suggestion.id]?.outcome === "applied" && !suggestion.commentOnly && suggestion.replacement.trim()) {
      // Once applied, the original is gone from Word: jump to the revised text.
      void runBusy("Locating in the document…", async () => {
        try {
          const latest = (await refreshSnapshot()) ?? snap;
          await locateSuggestion(latest, { original: suggestion.replacement }, 0);
          patchCard(suggestion.id, { error: null });
        } catch (error) {
          patchCard(suggestion.id, { error: errorMessage(error) });
        }
      });
      return;
    }
    void runBusy("Locating in the document…", async () => {
      try {
        const latest = (await refreshSnapshot()) ?? snap;
        const state = await ensureMatches(suggestion, latest);
        if (!state.matches) {
          return;
        }
        await locateSuggestion(latest, suggestion, state.matchIndex);
        patchCard(suggestion.id, { error: null });
      } catch (error) {
        patchCard(suggestion.id, { error: errorMessage(error) });
      }
    });
  }, [ensureMatches, hostStatus, patchCard, refreshSnapshot, runBusy]);

  const cycleMatch = useCallback((suggestion: AiSuggestion, direction: -1 | 1) => {
    const snap = snapshotRef.current;
    const state = cardsRef.current[suggestion.id];
    if (!snap || !state || !state.matches || state.matches < 2) {
      return;
    }
    const matchIndex = (state.matchIndex + direction + state.matches) % state.matches;
    patchCard(suggestion.id, { matchIndex });
    void runBusy("Locating in the document…", async () => {
      try {
        await locateSuggestion(snap, suggestion, matchIndex);
      } catch (error) {
        patchCard(suggestion.id, { error: errorMessage(error) });
      }
    });
  }, [patchCard, runBusy]);

  const recordDecision = useCallback(async (suggestion: AiSuggestion, status: SuggestionStatus, note: string) => {
    try {
      await updateSuggestionStatus(suggestion.id, status, {
        decidedBy: settingsRef.current.requesterName.trim() || (capabilities.hostName ?? "Word"),
        decisionNote: note
      });
    } catch {
      // A scratch suggestion the sidecar no longer holds — the pane's own state is the record.
    } finally {
      decisionsRecordedRef.current += 1;
    }
  }, []);

  /**
   * Apply suggestions inside an already-running busy scope, all in one batch
   * (a few round trips into Word, whatever the count). Cards are updated per
   * outcome; decisions are recorded in parallel afterwards.
   */
  const applyMany = useCallback(async (group: AiSuggestion[], snap: WordDocumentSnapshot): Promise<{ applied: AiSuggestion[]; failed: Array<{ suggestion: AiSuggestion; error: string }> }> => {
    const imageGroup = group.filter((suggestion) => suggestion.kind === "image" && suggestion.image);
    const tableGroup = group.filter((suggestion) => suggestion.kind === "table" && suggestion.table);
    const textGroup = group.filter((suggestion) => suggestion.kind !== "image" && suggestion.kind !== "table");
    // Tables first: each is verified against its grid at staging time, which a
    // text edit inside one of its cells (applied below) would change.
    const tableOutcomes: Array<{ suggestion: AiSuggestion; trackedChange: boolean } | { suggestion: AiSuggestion; error: string }> = [];
    for (const suggestion of tableGroup) {
      const state = cardsRef.current[suggestion.id];
      try {
        const result = await applyTableEdit(snap, suggestion, {
          trackChanges: settingsRef.current.trackChanges,
          highlightChanges: Boolean(settingsRef.current.highlightChanges),
          matchIndex: state && state.matches !== null && suggestion.table?.action === "insert" ? state.matchIndex : null
        });
        tableOutcomes.push({ suggestion, trackedChange: result.trackedChange });
      } catch (error) {
        tableOutcomes.push({ suggestion, error: errorMessage(error) });
      }
    }
    const items = textGroup.map((suggestion) => {
      const state = cardsRef.current[suggestion.id];
      return {
        id: suggestion.id,
        suggestion,
        matchIndex: state && state.matches !== null ? state.matchIndex : null,
        preferredOffset: preferredOffset(suggestion, snap)
      };
    });
    const outcomes = items.length ? await applySuggestions(snap, items, { trackChanges: settingsRef.current.trackChanges, highlightChanges: settingsRef.current.highlightChanges }) : [];
    // Autoheal: an edit whose text was not where expected gets a fresh read
    // of the document and one more try; if its passage changed since the
    // suggestion was made, the suggestion is rebased onto the current text
    // (src/autoheal.ts). Only edits that collide with the later changes are
    // left for the author, with a way to have them redone.
    const healed = new Map<string, string>();
    const alreadyThere = new Set<string>();
    const superseded = new Set<string>();
    const locateFailed = outcomes.filter((outcome) => !outcome.ok && /no longer contains|moved or changed|could not find|has changed|no longer exists/i.test(outcome.error));
    if (locateFailed.length) {
      const fresh = (await refreshSnapshot({ full: true })) ?? snap;
      const retry: typeof items = [];
      for (const failure of locateFailed) {
        const item = items.find((entry) => entry.id === failure.id);
        if (!item) continue;
        const suggestion = item.suggestion;
        const collapsed = (text: string) => text.replace(/\s+/g, " ").trim();
        if (collapsed(fresh.bodyText).includes(collapsed(suggestion.original))) {
          retry.push({ ...item, matchIndex: null, preferredOffset: preferredOffset(suggestion, fresh) });
          healed.set(item.id, "applied after re-reading the document");
          continue;
        }
        const rebased = rebaseSuggestion(fresh.bodyText, suggestion);
        if (rebased.kind === "clean") {
          const updated = { ...suggestion, original: rebased.original, replacement: rebased.replacement, emphasis: null };
          retry.push({ ...item, suggestion: updated, matchIndex: null, preferredOffset: preferredOffset(updated, fresh) });
          healed.set(item.id, "merged with the edits made to this passage since it was suggested");
        } else if (rebased.kind === "already") {
          alreadyThere.add(item.id);
        } else {
          superseded.add(item.id);
        }
      }
      const second = retry.length ? await applySuggestions(fresh, retry, {
        trackChanges: settingsRef.current.trackChanges,
        highlightChanges: settingsRef.current.highlightChanges
      }) : [];
      for (let index = 0; index < outcomes.length; index += 1) {
        const id = outcomes[index].id;
        const retried = second.find((outcome) => outcome.id === id);
        if (retried) {
          outcomes[index] = retried;
          if (!retried.ok) healed.delete(id);
        } else if (superseded.has(id)) {
          outcomes[index] = { id, ok: false, error: "This passage was changed after the suggestion was made, and the changes overlap the suggested edit, so it was not applied. Update it to the current text to try again." };
        }
      }
    }
    const byId = new Map(group.map((suggestion) => [suggestion.id, suggestion]));
    const applied: Array<{ suggestion: AiSuggestion; trackedChange: boolean }> = [];
    const failed: Array<{ suggestion: AiSuggestion; error: string }> = [];
    for (const outcome of tableOutcomes) {
      if ("error" in outcome) {
        patchCard(outcome.suggestion.id, { error: outcome.error });
        failed.push({ suggestion: outcome.suggestion, error: outcome.error });
      } else {
        patchCard(outcome.suggestion.id, { outcome: "applied", detail: outcome.trackedChange ? "tracked change" : "direct edit (Track Changes was off)", error: null });
        applied.push(outcome);
      }
    }
    // Figures: one Word round trip each (bytes come from the sidecar).
    // Index-based changes run first — replacements, then deletions from the
    // last picture back — so no change shifts the index of another; inserts
    // find their place by anchor text.
    const imageRank = (suggestion: AiSuggestion) => {
      const image = suggestion.image as AiImageReplacement;
      return image.action === "insert" ? Number.MAX_SAFE_INTEGER : image.action === "delete" ? 1_000_000 - (image.index ?? 0) : 0;
    };
    for (const suggestion of [...imageGroup].sort((a, b) => imageRank(a) - imageRank(b))) {
      const image = suggestion.image;
      if (!image) {
        continue;
      }
      try {
        let result: { trackedChange: boolean };
        if (image.action === "insert") {
          const state = cardsRef.current[suggestion.id];
          const base64 = await fetchImageAsBase64(image.url);
          result = await insertPicture(snap, suggestion, base64, {
            trackChanges: settingsRef.current.trackChanges,
            matchIndex: state && state.matches !== null ? state.matchIndex : null,
            caption: image.caption ?? null
          });
        } else if (image.index === null) {
          throw new Error("This image suggestion does not say which picture it changes.");
        } else if (image.action === "delete") {
          result = await deletePicture(image.index, { trackChanges: settingsRef.current.trackChanges });
        } else {
          const base64 = await fetchImageAsBase64(image.url);
          result = await replaceInlinePicture(image.index, base64, { trackChanges: settingsRef.current.trackChanges });
        }
        patchCard(suggestion.id, { outcome: "applied", detail: result.trackedChange ? "tracked change" : "direct edit (Track Changes was off)", error: null, ...(image.action === "insert" ? {} : { matches: 1, matchIndex: 0 }) });
        applied.push({ suggestion, trackedChange: result.trackedChange });
      } catch (error) {
        patchCard(suggestion.id, { error: errorMessage(error) });
        failed.push({ suggestion, error: errorMessage(error) });
      }
    }
    for (const outcome of outcomes) {
      const suggestion = byId.get(outcome.id);
      if (!suggestion) {
        continue;
      }
      if (alreadyThere.has(outcome.id)) {
        patchCard(suggestion.id, { outcome: "applied", detail: "already in the document", error: null, superseded: false });
        applied.push({ suggestion, trackedChange: false });
        continue;
      }
      if (outcome.ok) {
        patchCard(suggestion.id, {
          outcome: "applied",
          superseded: false,
          detail: `${outcome.result.trackedChange ? "tracked change" : "direct edit (Track Changes was off)"}${healed.has(outcome.id) ? ` · ${healed.get(outcome.id)}` : ""}${outcome.result.restoredGaps ? ` · restored ${outcome.result.restoredGaps} missing space${outcome.result.restoredGaps === 1 ? "" : "s"}` : ""}${outcome.result.unformatted ? " · its bold/italic could not be set — check the formatting" : ""}`,
          error: null,
          matches: outcome.result.matches,
          matchIndex: outcome.result.matchIndex,
          revisions: outcome.result.revisions?.length ? outcome.result.revisions : null
        });
        applied.push({ suggestion, trackedChange: outcome.result.trackedChange });
      } else {
        patchCard(suggestion.id, { error: outcome.error, superseded: superseded.has(outcome.id) });
        failed.push({ suggestion, error: outcome.error });
      }
    }
    if (applied.length) {
      lastPushedTextRef.current = null;
      const appliedIds = new Set(applied.map((entry) => entry.suggestion.id));
      for (const other of suggestionsRef.current) {
        if (!appliedIds.has(other.id) && !cardsRef.current[other.id]?.outcome) {
          patchCard(other.id, { matches: null });
        }
      }
      await Promise.all(applied.map((entry) => recordDecision(entry.suggestion, "accepted", entry.trackedChange ? `Applied in ${hostLabel()} as a tracked change` : `Applied in ${hostLabel()}`)));
    }
    return { applied: applied.map((entry) => entry.suggestion), failed };
  }, [patchCard, preferredOffset, recordDecision, refreshSnapshot]);

  const apply = useCallback((suggestion: AiSuggestion) => {
    const snap = snapshotRef.current;
    if (!snap || hostStatus !== "ready" || suggestion.commentOnly) {
      return;
    }
    setActiveId(suggestion.id);
    void runBusy(`Applying in ${hostLabel()}…`, async () => {
      const { applied, failed } = await applyMany([suggestion], snap);
      if (applied.length) {
        const detail = cardsRef.current[suggestion.id]?.detail ?? "";
        showNotice("success", detail.startsWith("tracked")
          ? `Applied as a tracked change — review it in ${hostLabel()}.`
          : hostLabel() === "Word" ? "Applied directly (Word's Track Changes is off)." : `Applied in ${hostLabel()}.`);
      } else {
        showNotice("error", failed[0]?.error ?? "Could not apply this suggestion.");
      }
      await refreshSnapshot();
    });
  }, [applyMany, hostStatus, refreshSnapshot, runBusy, showNotice]);

  /** Apply a whole section of the reply as one batch: one read of Word before, one after. */
  const applyGroup = useCallback((group: AiSuggestion[]) => {
    if (hostStatus !== "ready" || !group.length) {
      return;
    }
    const candidates = group.filter((suggestion) => !cardsRef.current[suggestion.id]?.outcome && !suggestion.commentOnly);
    if (!candidates.length) {
      return;
    }
    void runBusy(`Applying ${candidates.length} change${candidates.length === 1 ? "" : "s"} in ${hostLabel()}…`, async () => {
      const snap = (await refreshSnapshot()) ?? snapshotRef.current;
      if (!snap) {
        showNotice("error", `Could not read the document from ${hostLabel()}.`);
        return;
      }
      setActiveId(candidates[0].id);
      const { applied, failed } = await applyMany(candidates, snap);
      await refreshSnapshot();
      showNotice(failed.length ? "error" : "success", failed.length
        ? `Applied ${applied.length} of ${candidates.length}; could not apply: ${failed.map((entry) => entry.suggestion.title).join(", ")}.`
        : `Applied ${applied.length} suggestion${applied.length === 1 ? "" : "s"} as ${settingsRef.current.trackChanges === "always" ? "tracked changes" : "edits"}.`);
    });
  }, [applyMany, hostStatus, refreshSnapshot, runBusy, showNotice]);

  const comment = useCallback((suggestion: AiSuggestion) => {
    const snap = snapshotRef.current;
    if (!snap || hostStatus !== "ready") {
      return;
    }
    setActiveId(suggestion.id);
    const host = capabilities.hostName ?? "Word";
    void runBusy(`Adding a ${host} comment…`, async () => {
      try {
        if (suggestion.kind === "image" && suggestion.image && suggestion.image.index !== null) {
          await commentInlinePicture(suggestion.image.index, buildCommentText(suggestion));
        } else {
          const state = await ensureMatches(suggestion, snap);
          if (!state.matches) {
            return;
          }
          await commentSuggestion(snap, suggestion, buildCommentText(suggestion), state.matchIndex);
        }
        patchCard(suggestion.id, { outcome: "commented", detail: null, error: null });
        await recordDecision(suggestion, "accepted", `Left as a ${host} comment`);
        showNotice("success", `Comment added in ${host}.`);
      } catch (error) {
        patchCard(suggestion.id, { error: errorMessage(error) });
        showNotice("error", errorMessage(error));
      }
    });
  }, [capabilities.hostName, ensureMatches, hostStatus, patchCard, recordDecision, runBusy, showNotice]);

  const dismiss = useCallback((suggestion: AiSuggestion) => {
    patchCard(suggestion.id, { outcome: "dismissed", detail: null, error: null });
    void recordDecision(suggestion, "rejected", `Dismissed in the ${hostLabel()} pane`);
  }, [patchCard, recordDecision]);

  const restore = useCallback((suggestion: AiSuggestion) => {
    void recordDecision(suggestion, "pending", "").then(() => patchCard(suggestion.id, { outcome: null, detail: null, error: null }));
  }, [patchCard, recordDecision]);

  /**
   * Undo an applied suggestion: apply its inverse (the revised text back to
   * the original), then return the card to pending so it can be applied
   * again. Fails without changing anything when the text has since changed.
   */
  const revert = useCallback((suggestion: AiSuggestion) => {
    const snap = snapshotRef.current;
    const inverse = revertSuggestionOf(suggestion);
    if (!snap || hostStatus !== "ready" || !inverse || cardsRef.current[suggestion.id]?.outcome !== "applied") {
      return;
    }
    setActiveId(suggestion.id);
    void runBusy(`Reverting in ${hostLabel()}…`, async () => {
      const latest = (await refreshSnapshot()) ?? snap;
      try {
        // Applied as tracked changes that are still there: reject them, as Word's Reject would.
        const revisions = cardsRef.current[suggestion.id]?.revisions;
        const rejected = revisions?.length ? await rejectTrackedRevisions(revisions) : "missing";
        if (rejected === "ambiguous") {
          throw new Error("The same tracked change appears more than once in the document — reject this one in Word's Review tab.");
        }
        const flat = (text: string) => text.replace(/\s+/g, " ").trim();
        const undoneInWord = suggestion.kind !== "table" && suggestion.kind !== "image" && Boolean(suggestion.replacement.trim()) && !flat(latest.bodyText).includes(flat(suggestion.replacement)) && flat(latest.bodyText).includes(flat(suggestion.original));
        if (rejected === "rejected" || undoneInWord) {
          // Done: the document is as it was, with no new markup (or the change was already undone in Word).
        } else if (inverse.kind === "table") {
          await applyTableEdit(latest, inverse, { trackChanges: settingsRef.current.trackChanges, highlightChanges: false, matchIndex: null });
        } else {
          const [outcome] = await applySuggestions(latest, [{ id: inverse.id, suggestion: inverse, matchIndex: null, preferredOffset: preferredOffset(inverse, latest) }], { trackChanges: settingsRef.current.trackChanges, highlightChanges: false });
          if (!outcome?.ok) {
            throw new Error("The applied text is no longer in the document as it was applied — it may have been edited since. Undo it in the document instead.");
          }
        }
      } catch (error) {
        patchCard(suggestion.id, { error: errorMessage(error) });
        showNotice("error", errorMessage(error));
        return;
      }
      lastPushedTextRef.current = null;
      // The sidecar first: until it knows, a pending card with an accepted suggestion reads as decided elsewhere.
      await recordDecision(suggestion, "pending", `Applied, then reverted in ${hostLabel()}`);
      patchCard(suggestion.id, { outcome: null, detail: REVERTED_DETAIL, error: null, matches: null, revisions: null });
      showNotice("success", "Reverted — the original text is back. The suggestion is pending again.");
      await refreshSnapshot();
    });
  }, [hostStatus, patchCard, preferredOffset, recordDecision, refreshSnapshot, runBusy, showNotice]);

  /** Forget the provider sessions and the transcript, but keep pending cards (carried into the new conversation) and attachments. */
  /** Save what is outstanding, then start over (or forget) the document's saved conversation. */
  const resetSavedConversation = useCallback((mode: "new" | "clear") => {
    const key = conversationKeyRef.current;
    const sync = conversationSyncRef.current;
    if (!key || !sync) {
      return;
    }
    // A catch-up read before this is dropped: it would bring back what is being cleared.
    syncGenerationRef.current += 1;
    void sync.flush();
    void sync.after(async () => {
      const { epoch, rev } = await resetConversationOnSidecar("", key, mode);
      if (conversationKeyRef.current === key) {
        if (epoch !== null) {
          conversationEpochRef.current = epoch;
        }
        noteOwnRevision(rev);
      }
    });
    sync.forget();
    setEarlierCursor(null);
  }, []);

  const startNewConversation = useCallback(() => {
    const pending = suggestionsRef.current.filter((suggestion) => !cardsRef.current[suggestion.id]?.outcome);
    agentSessionsRef.current = {};
    resetSavedConversation("new");
    const now = new Date().toISOString();
    const carried: ChatTurn[] = pending.length
      ? [{
          id: turnId(),
          role: "assistant",
          at: now,
          text: `Carried over ${pending.length} pending suggestion${pending.length === 1 ? "" : "s"} from the previous conversation.`,
          status: "done",
          engine: describeProposers(pending),
          suggestionIds: pending.map((suggestion) => suggestion.id),
          progress: null,
          origin: "session",
          activity: []
        }]
      : [];
    setTurns([
      { id: turnId(), role: "system", at: now, text: "New conversation — earlier turns are no longer sent to the AI.", tone: "info" },
      ...carried
    ]);
    setRequestState("idle");
    setActiveId(pending[0]?.id ?? null);
  }, [resetSavedConversation]);

  /** A note typed on a card: sent as a request about that one suggestion; the reply revises it. */
  const discuss = useCallback((suggestion: AiSuggestion, note: string) => {
    setActiveId(suggestion.id);
    const focus: AiRequestFocus = {
      suggestionId: suggestion.id,
      ref: suggestion.ref ?? null,
      title: suggestion.title || "Suggested revision",
      original: suggestion.original,
      replacement: suggestion.replacement,
      rationale: suggestion.rationale || null,
      decision: focusDecision(cardsRef.current[suggestion.id])
    };
    void ask({ instruction: note, focus });
  }, [ask]);

  const clearConversation = useCallback(() => {
    for (const suggestion of suggestionsRef.current) {
      if (!cardsRef.current[suggestion.id]?.outcome) {
        void recordDecision(suggestion, "rejected", `Cleared from the ${hostLabel()} pane`);
      }
    }
    setTurns([]);
    setSuggestions([]);
    setCards({});
    setActiveId(null);
    setRequestState("idle");
    agentSessionsRef.current = {};
    resetSavedConversation("clear");
  }, [recordDecision, resetSavedConversation]);

  /* ------------------------------------------------------------------ */
  /* Attachments (reference files sent with every request)             */
  /* ------------------------------------------------------------------ */

  const addFiles = useCallback((files: File[]) => {
    const room = AI_ATTACHMENT_LIMIT - attachmentsRef.current.length - uploadsRef.current.size;
    if (room <= 0) {
      showNotice("error", `At most ${AI_ATTACHMENT_LIMIT} reference files can be attached — remove one first.`);
      return;
    }
    const accepted = files.slice(0, room);
    if (accepted.length < files.length) {
      showNotice("info", `Only ${accepted.length} of ${files.length} files attached (limit ${AI_ATTACHMENT_LIMIT}).`);
    }
    for (const file of accepted) {
      const id = (uploadSeqRef.current += 1);
      setUploading((current) => [...current, { id, name: file.name }]);
      const upload = uploadAttachment(file).then((attachment) => {
        const next = [...attachmentsRef.current.filter((item) => item.name !== attachment.name), attachment];
        // The ref moves now, not at the next render: a send waiting on this upload reads it straight after.
        attachmentsRef.current = next;
        setAttachments(next);
        showNotice("success", `Attached ${attachment.name}${attachment.text.length ? ` (${(attachment.chars ?? attachment.text.length).toLocaleString()} characters extracted${attachment.truncated && !attachment.textPath ? ", truncated" : ""})` : " — no text could be extracted"}.`);
      }).catch((error) => {
        showNotice("error", `Could not attach ${file.name}: ${errorMessage(error)}`);
      }).finally(() => {
        uploadsRef.current.delete(upload);
        setUploading((current) => current.filter((item) => item.id !== id));
      });
      uploadsRef.current.add(upload);
    }
  }, [showNotice]);

  const removeAttachment = useCallback((name: string) => {
    setAttachments((current) => current.filter((attachment) => attachment.name !== name));
  }, []);

  /* ------------------------------------------------------------------ */
  /* Derived view state                                                 */
  /* ------------------------------------------------------------------ */

  const pendingSuggestions = useMemo(() => suggestions.filter((suggestion) => (cards[suggestion.id]?.outcome ?? null) === null), [cards, suggestions]);

  useEffect(() => {
    if (!pendingSuggestions.length) {
      return;
    }
    if (!activeId || !pendingSuggestions.some((suggestion) => suggestion.id === activeId)) {
      setActiveId(pendingSuggestions[0].id);
    }
  }, [activeId, pendingSuggestions]);

  const navigate = useCallback((direction: -1 | 1) => {
    if (!pendingSuggestions.length) {
      return;
    }
    const index = pendingSuggestions.findIndex((suggestion) => suggestion.id === activeId);
    const next = pendingSuggestions[index < 0 ? 0 : (index + direction + pendingSuggestions.length) % pendingSuggestions.length];
    locate(next);
    if (typeof document !== "undefined") {
      document.querySelector<HTMLElement>(`[data-suggestion-id="${next.id}"]`)?.scrollIntoView({ block: "nearest" });
    }
  }, [activeId, locate, pendingSuggestions]);

  useEffect(() => {
    // A rebuilt Writer reaches the open pane by itself (paneUpdate.ts), between turns.
    let stopped = false;
    const idle = () => !stopped && !runsRef.current.size && !busyRef.current && !uploadsRef.current.size && conversationKeyRef.current !== null;
    const reloadWith = (reload: () => void) => {
      stopped = true;
      try {
        sessionStorage.setItem(PANE_CARRY_KEY, JSON.stringify({ attachments: attachmentsRef.current, instruction: instructionRef.current } satisfies PaneCarry));
      } catch {
        // Without session storage the attachments need re-adding; the conversation is saved regardless.
      }
      void conversationSyncRef.current?.flush().finally(reload);
    };
    const check = () => {
      if (stopped) {
        return;
      }
      void reloadPaneIfOutdated({
        loaded: () => loadedEntryScript(),
        served: () => servedEntryScript(),
        idle,
        reload: () => reloadWith(() => window.location.reload())
      });
      // The Chrome extension's panel has newer code: reload it (and this pane with it) between turns.
      if (hostWantsReload() && idle()) {
        reloadWith(reloadHost);
      }
    };
    const timer = setInterval(check, PANE_UPDATE_CHECK_MS);
    window.addEventListener("focus", check);
    return () => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, []);

  useEffect(() => {
    // Keyboard handling is deliberately minimal in a pane where people type:
    // no letter shortcuts at all, and the arrow keys / Enter only act while a
    // suggestion card itself has focus (standard list behaviour), never from
    // the window at large.
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target || typeof target.closest !== "function" || !target.closest(".wp-card")) {
        return;
      }
      const active = activeId ? suggestionsRef.current.find((suggestion) => suggestion.id === activeId) : null;
      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          navigate(1);
          break;
        case "ArrowUp":
          event.preventDefault();
          navigate(-1);
          break;
        case "Enter":
          if (active) {
            event.preventDefault();
            locate(active);
          }
          break;
        default:
          break;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeId, locate, navigate]);

  const presets = useMemo<WordPreset[]>(() => [
    ...WORD_PRESETS,
    ...generalBuiltInRoutines.map((routine) => ({ group: "Writing", id: routine.id, instruction: routine.prompt, label: routine.label, title: routine.title })),
    ...r01BuiltInRoutines.map((routine) => ({ group: "NIH R01", id: routine.id, instruction: routine.prompt, label: routine.label, title: routine.title }))
  ], []);

  const scopeOptions = useMemo<ScopeOption[]>(() => [
    { id: "auto", label: "Auto", detail: "Selection when you have one, otherwise the whole document with your position attached" },
    { id: "selection", label: "Selection", detail: "Only the selected text", disabled: !focus?.selection },
    { id: "paragraph", label: "Paragraph", detail: "The paragraph at the caret", disabled: !focus || focus.cursorParagraphIndex === null },
    { id: "viewport", label: "Visible", detail: "The pages currently on screen", disabled: !focus?.viewport },
    { id: "document", label: "Document", detail: "The whole document" }
  ], [focus]);

  const providerOptions = useMemo(() => {
    const status = new Map((health?.providerStatus ?? []).map((provider) => [provider.name, provider.available]));
    return (["claude", "codex", "antigravity"] as const).map((value) => ({
      value,
      label: value === "claude" ? "Claude" : providerName(value),
      available: status.get(value) ?? true
    }));
  }, [health]);

  const contextStrip = useMemo(() => {
    const described = describeFocus(snapshot, focus);
    return {
      documentName: snapshot?.documentName ?? null,
      wordCount: snapshot ? wordCount(snapshot.bodyText) : 0,
      heading: described.heading,
      position: described.position,
      selection: described.selection,
      viewport: described.viewport,
      stale: Boolean(focus?.stale),
      sharedWithAgents,
      trail: trail.slice(-3).reverse().map((entry) => excerpt(entry.excerpt, 42)),
      readError
    };
  }, [focus, readError, sharedWithAgents, snapshot, trail]);

  const capabilityRows = useMemo<CapabilityRow[]>(() => [
    { label: `${capabilities.hostName ?? "Word"} host`, ok: capabilities.host, detail: capabilities.host ? `${capabilities.platform ?? "desktop"}${capabilities.officeVersion ? ` · Office ${capabilities.officeVersion}` : ""}` : hostDetail },
    { label: "Tracked changes & comments", ok: capabilities.trackChanges && capabilities.comments, detail: capabilities.trackChanges ? "WordApi 1.4" : capabilities.hostName === "Google Docs" ? "Google Docs applies edits directly — turn on change highlighting below" : "Needs WordApi 1.4 (update Word)" },
    { label: "Viewport (pages on screen)", ok: capabilities.viewport, detail: capabilities.viewport ? "WordApiDesktop 1.2" : capabilities.hostName === "Word" || !capabilities.hostName ? "Not available in this Word build — caret and selection still work" : `${capabilities.hostName} does not report the pages on screen — caret and selection still work` },
    { label: "Selection events", ok: capabilities.selectionEvents, detail: capabilities.selectionEvents ? "Live caret tracking" : "Polling only" },
    { label: "Paragraph events", ok: capabilities.paragraphEvents, detail: capabilities.paragraphEvents ? "WordApi 1.6 — re-reads on edits" : "Polling every 20 s" },
    { label: "Writer sidecar", ok: sidecarStatus === "ok", detail: sidecarDetail },
    { label: "Served from", ok: true, detail: typeof location !== "undefined" ? location.origin : "" }
  ], [capabilities, hostDetail, sidecarDetail, sidecarStatus]);

  const mockControls = useMemo(() => {
    const mock = mockHost();
    if (!mock) {
      return null;
    }
    return [
      { label: "Caret → Aim 2", run: () => { const index = mock.text.indexOf("Using the model"); mock.setSelection(index, index); } },
      { label: "Select a sentence", run: () => mock.selectText("It is important to note that the preliminary data (Fig. 1) demonstrate feasibility of the approach in our hands [1,2].") },
      { label: "Scroll to Approach", run: () => { mock.scrollTo(mock.text.indexOf("Rationale.")); mock.fireSelectionChanged(); } },
      { label: "Edit outside pane", run: () => { const index = mock.text.indexOf("Innovation"); mock.replaceRange(index, index + "Innovation".length, "Innovation and impact"); } }
    ];
  }, []);

  // Typing while a request runs is fine: the message queues and is sent when
  // the turn ends. Only apply/locate work (busyLabel) blocks sending.
  const canAsk = hostStatus === "ready" && sidecarStatus === "ok" && Boolean(instruction.trim()) && (requestState === "running" || !busyLabel);

  const setModelPreference = useCallback((patch: Partial<ModelPreference>) => {
    setSettings((current) => {
      const provider = current.provider;
      const existing = current.models[provider] ?? { model: null, reasoning: null };
      return { ...current, models: { ...current.models, [provider]: { ...existing, ...patch } } };
    });
  }, []);

  return (
    <WordPane
      activeSuggestionId={activeId}
      attachments={attachments}
      uploading={uploading}
      onAddFiles={addFiles}
      onRemoveAttachment={removeAttachment}
      busyLabel={busyLabel}
      canAsk={canAsk}
      capabilityRows={capabilityRows}
      cardState={cardState}
      paragraphPreview={paragraphPreview}
      contextStrip={contextStrip}
      hostDetail={hostDetail}
      hostStatus={hostStatus}
      instruction={instruction}
      mockControls={mockControls}
      modelControls={{
        catalog: activeCatalog,
        loading: catalogLoading,
        model: modelPreference.model,
        reasoning: modelPreference.reasoning,
        speed: modelPreference.speed ?? null,
        onModelChange: (model) => {
          // A speed tier the newly chosen model does not offer falls back to the default.
          const effective = model ?? activeCatalog?.defaults.model ?? null;
          const offered = activeCatalog?.models.find((entry) => entry.id === effective)?.speedTiers ?? [];
          const speed = modelPreference.speed;
          setModelPreference({ model, ...(speed && speed !== "default" && !offered.some((tier) => tier.id === speed) ? { speed: null } : {}) });
        },
        onReasoningChange: (reasoning) => setModelPreference({ reasoning }),
        onSpeedChange: (speed) => setModelPreference({ speed }),
        onRefresh: () => void loadCatalog(true)
      }}
      notice={notice}
      onApply={apply}
      onApplyGroup={applyGroup}
      onAsk={() => void ask()}
      onClearConversation={clearConversation}
      onNewConversation={startNewConversation}
      hasEarlierTurns={earlierCursor !== null}
      loadingEarlierTurns={loadingEarlier}
      onLoadEarlierTurns={() => void loadEarlierTurns()}
      onDiscuss={discuss}
      queued={queued ? { text: queued.text, passage: selectionExcerpt(queued.selection, 60) } : null}
      onSendQueuedNow={() => void sendQueuedNow()}
      onSendQueuedInParallel={sendQueuedInParallel}
      onQueue={() => void queueTyped()}
      onCancelQueued={cancelQueued}
      onComment={comment}
      onCycleMatch={cycleMatch}
      onDismiss={dismiss}
      onInstructionChange={setInstruction}
      onLocate={locate}
      onNavigate={navigate}
      onPreset={(preset) => {
        setInstruction(preset.instruction);
        const scope = (preset as WordPreset).scope;
        if (scope) {
          setSettings((current) => ({ ...current, scope }));
        }
        showNotice("info", `Loaded "${preset.label}".`);
      }}
      onProviderChange={(provider) => setSettings((current) => ({ ...current, provider }))}
      onRestore={restore}
      onRevert={revert}
      onScopeChange={(scope) => setSettings((current) => ({ ...current, scope }))}
      onSettingsChange={(patch) => setSettings((current) => ({ ...current, ...patch }))}
      onStop={stop}
      runCount={runCount}
      onNewAgent={askNewAgent}
      onStopTurn={stopTurn}
      onSteerIntoTurn={steerIntoTurn}
      steerTargetTurnId={steerTarget ? runsRef.current.get(steerTarget)?.turnId ?? null : null}
      onSync={() => {
        lastPushedTextRef.current = null;
        void runBusy("Re-reading the document…", async () => {
          await refreshSnapshot({ full: true });
          showNotice("info", `Document re-read from ${hostLabel()}.`);
        });
      }}
      pendingCount={pendingSuggestions.length}
      presets={presets}
      writingStyle={settings.writingStyle}
      onWritingStyleChange={(writingStyle) => setSettings((current) => ({ ...current, writingStyle }))}
      provider={settings.provider}
      providerOptions={providerOptions}
      requestState={requestState}
      scope={settings.scope}
      scopeLabel={scopeResolution?.label ?? (readError ? "Document not readable" : "Waiting for the document…")}
      scopeOptions={scopeOptions}
      hostName={capabilities.hostName ?? "Word"}
      tracksChanges={capabilities.trackChanges}
      settings={{ requesterName: settings.requesterName, trackChanges: settings.trackChanges, highlightChanges: settings.highlightChanges, shareWithAgents: settings.shareWithAgents, mirrorChat: settings.mirrorChat, toolAccess: settings.toolAccess, parallelDrafts: settings.parallelDrafts }}
      sidecarDetail={sidecarDetail}
      sidecarStatus={sidecarStatus}
      suggestionById={suggestionById}
      turns={turns}
    />
  );
}

/* -------------------------------------------------------------------- */
/* helpers                                                              */
/* -------------------------------------------------------------------- */

/** What exactly went to the AI — the user turn shows this so nothing is sent silently. */
export function summarizeSent(
  request: WordLiveSuggestionRequest,
  scopeLabel: string,
  snapshot: WordDocumentSnapshot,
  focus: WordFocusState | null,
  trailLength: number,
  outlineLength: number,
  engine: string
): SentSummary {
  const scoped = request.mode === "selection" && request.selection ? request.selection.text : request.documentText;
  const paragraph = focus && focus.cursorParagraphIndex !== null ? snapshot.paragraphs[focus.cursorParagraphIndex] ?? null : null;
  const heading = paragraph ? nearestHeading(snapshot.paragraphs, paragraph.index) : null;
  return {
    scopeLabel,
    mode: request.mode,
    words: wordCount(scoped),
    chars: scoped.length,
    from: request.mode === "selection" && request.selection ? request.selection.from : null,
    to: request.mode === "selection" && request.selection ? request.selection.to : null,
    documentWords: wordCount(request.documentText),
    documentChars: request.documentText.length,
    excerptStart: excerpt(scoped.slice(0, 200), 110),
    excerptEnd: scoped.length > 260 ? excerpt(scoped.slice(-200), 70) : "",
    context: {
      cursor: paragraph ? `¶ ${paragraph.index + 1} of ${snapshot.paragraphs.length}` : null,
      heading: heading ? excerpt(heading.text, 60) : null,
      viewport: focus?.viewport && focus.viewport.pages.length ? `viewing page${focus.viewport.pages.length === 1 ? "" : "s"} ${describePages(focus.viewport.pages)}` : null,
      selectionWords: focus?.selection ? wordCount(focus.selection.text) : null,
      trail: trailLength,
      outline: outlineLength
    },
    engine,
    documentName: request.documentName ?? null,
    attachments: (request.attachments ?? []).map((attachment) => ({ name: attachment.name, chars: attachment.text.length, truncated: Boolean(attachment.truncated) })),
    conversationTurns: request.conversation?.length ?? 0,
    resumed: Boolean(request.agentSessionId)
  };
}

const DIGEST_TURN_LIMIT = 16;

/** The chat so far, with what happened to each staged suggestion, for the next request. */
export function buildConversationDigest(turns: ChatTurn[], suggestions: AiSuggestion[], cards: Record<string, CardState>): AiConversationTurn[] {
  const byId = new Map(suggestions.map((suggestion) => [suggestion.id, suggestion]));
  const digest: AiConversationTurn[] = [];
  let lastReply: Extract<ChatTurn, { role: "assistant" }> | null = null;
  for (const turn of turns) {
    if (turn.role === "user") {
      // What was selected when the user wrote it: "is this accurate?" means nothing later without it.
      const passage = turn.sent?.mode === "selection" ? turn.sent.excerptStart : turn.selectionExcerpt ?? null;
      const about = turn.focus ? `[About ${turn.focus.ref ? `${turn.focus.ref} ` : ""}"${turn.focus.title}"] ` : "";
      // Sent into a running reply: that agent's session already has it.
      const into = turn.steered ? (turn.steeredInto ? turns.find((other) => other.id === turn.steeredInto) : lastReply) : null;
      const steeredInto = into?.role === "assistant" && !into.parallel && into.status !== "error" ? into.provider ?? null : null;
      digest.push({ role: "user", content: `${about}${passage ? `[On the passage "${passage}"] ` : ""}${turn.text}`, ...(steeredInto ? { steeredInto } : {}) });
    } else if (turn.role === "assistant" && turn.origin !== "session") {
      lastReply = turn;
    }
    if (turn.role === "assistant" && turn.status !== "running" && turn.origin !== "session") {
      const decisions = turn.suggestionIds
        .map((id) => byId.get(id))
        .filter((suggestion): suggestion is AiSuggestion => suggestion !== undefined)
        .map((suggestion): AiConversationDecision => {
          const state = cards[suggestion.id];
          return {
            ref: suggestion.ref ?? null,
            title: suggestion.title,
            status: state?.outcome === "revised" ? "superseded" : state?.outcome ?? "pending",
            note: !state?.outcome && state?.detail === REVERTED_DETAIL ? "applied, then reverted by the user" : state?.outcome === "dismissed" ? state.detail : state?.outcome === "decided-elsewhere" ? state.detail : state?.outcome === "revised" ? "replaced by a revision after the user's feedback" : null
          };
        });
      digest.push({
        role: "assistant",
        content: turn.text || (turn.status === "error" ? "(the request failed)" : ""),
        ...(decisions.length ? { decisions } : {}),
        // Which agent answered: a resumed session of another one is told what it missed.
        ...(turn.provider ? { provider: turn.provider } : {}),
        ...(turn.status === "error" ? { failed: true } : {}),
        ...(turn.parallel ? { parallel: true } : {})
      });
    }
  }
  return digest.slice(-DIGEST_TURN_LIMIT);
}

export function buildCommentText(suggestion: AiSuggestion): string {
  const replacement = suggestion.replacement.trim();
  const lines = [
    `Nebula Writer — ${suggestion.title.trim() || "Suggested revision"}`,
    ""
  ];
  if (suggestion.commentOnly || !replacement) {
    lines.push(suggestion.rationale.trim() || "(No rationale provided.)");
  } else {
    lines.push("Suggested:", replacement, "", "Why:", suggestion.rationale.trim() || "(No rationale provided.)");
  }
  const meta = [
    suggestion.proposedBy ? `proposed by ${suggestion.proposedBy}` : null,
    Number.isFinite(suggestion.confidence) ? `confidence ${Math.round(Math.max(0, Math.min(1, suggestion.confidence)) * 100)}%` : null
  ].filter(Boolean);
  if (meta.length) {
    lines.push("", `(${meta.join(" · ")})`);
  }
  return lines.join("\n");
}

function describeProposers(suggestions: AiSuggestion[]): string {
  const names = [...new Set(suggestions.map((suggestion) => suggestion.proposedBy).filter((name): name is string => Boolean(name)))];
  return names.length ? names.join(", ") : "A Writer agent";
}

function describeProgress(stage: string, passIndex: number | null, passTotal: number | null): string {
  const pass = passIndex !== null && passTotal !== null && passTotal > 1 ? ` (pass ${passIndex} of ${passTotal})` : "";
  return `${stage}${pass}`;
}

function providerLabel(provider: string): string {
  return providerCliName(provider);
}

/** Raw base64 (as Office.js returns it) to a Blob whose type is sniffed from the leading bytes. */
function base64ToBlob(base64: string): Blob | null {
  const clean = base64.replace(/^data:[^,]*,/, "").trim();
  if (!clean) {
    return null;
  }
  const type = clean.startsWith("iVBOR") ? "image/png"
    : clean.startsWith("/9j/") ? "image/jpeg"
      : clean.startsWith("R0lGOD") ? "image/gif"
        : clean.startsWith("UklGR") ? "image/webp"
          : null;
  if (!type) {
    return null;
  }
  try {
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new Blob([bytes], { type });
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A suggestion that adds a new figure (placed by its anchor text, like a text edit). */
function isFigureInsert(suggestion: AiSuggestion): boolean {
  return suggestion.kind === "image" && suggestion.image?.action === "insert";
}
