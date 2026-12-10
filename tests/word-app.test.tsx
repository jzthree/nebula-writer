import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiSuggestion, WordLiveSuggestionRequest, WriterChatMessage } from "../src/shared";
import { MockWordHost, sampleGrantDocument } from "../src/word/mockOffice";

const captured: {
  requests: WordLiveSuggestionRequest[];
  contextPushes: unknown[];
  statusUpdates: Array<{ id: string; status: string; note?: string }>;
  chat: WriterChatMessage[];
  catalogFetches: boolean[];
  /** Antigravity's models as `agy models` lists them; null leaves Antigravity out of the catalog. */
  antigravityModels: Array<{ id: string; label: string; source: "catalog" }> | null;
  imageUploads: Array<Record<string, unknown>>;
  steers: Array<{ runId: string; text: string }>;
  stops: string[];
  steerOk: boolean;
  releaseUpload?: () => void;
} = {
  requests: [],
  contextPushes: [],
  statusUpdates: [],
  chat: [],
  catalogFetches: [],
  antigravityModels: null,
  imageUploads: [],
  steers: [],
  stops: [],
  steerOk: true
};

const ORIGINAL = "Chromatin accessibility is actually a very important determinant of gene regulation, and it is the case that many studies have looked at it.";
const REPLACEMENT = "Chromatin accessibility is a key determinant of gene regulation, and many studies have examined it.";
/** A change that runs past one sentence (the paragraph preview is offered only for those). */
const SIGNIFICANCE_TWO_SENTENCES = "regulatory variation contributes substantially to disease risk. However, the mechanisms remain poorly understood";

// Detached runs a reopened pane picks up: run id → the result the sidecar holds.
const runs = vi.hoisted(() => ({ results: new Map<string, unknown>(), Gone: class RunGoneError extends Error {}, stopped: new Map<string, () => void>(), held: [] as Array<() => void> }));

// The saved conversation: the real store, in memory, behind the client calls.
const sessionFetch = vi.hoisted(() => ({ hold: false, release: null as null | ((payload: unknown) => void), onUpdated: null as null | (() => void), onProgress: null as null | ((progress: unknown, queue: unknown[]) => void), onConversationUpdated: null as null | ((tag: string, rev: number) => void), onConnection: null as null | ((connected: boolean) => void) }));
const conversations = vi.hoisted(() => ({ store: null as null | import("../server/conversation-store").ConversationStore, writes: 0 }));
vi.mock("../src/sidecarClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/sidecarClient")>()),
  fetchConversationFromSidecar: async (_base: string, key: string, options: { before?: number | null; limit?: number } = {}) => conversations.store!.read(key, options),
  fetchConversationChangesFromSidecar: async (_base: string, key: string, since: number) => conversations.store!.changes(key, since),
  writeConversationToSidecar: async (_base: string, key: string, change: import("../server/conversation-store").ConversationWrite) => {
    conversations.writes += 1;
    return { rev: conversations.store!.write(key, change) };
  },
  resetConversationOnSidecar: async (_base: string, key: string, mode: "new" | "clear") => conversations.store!.reset(key, mode)
}));

vi.mock("../src/word/writerClient", () => ({
  fetchHealth: async () => ({
    ok: true,
    local: true,
    cliEnabled: true,
    providers: ["codex", "claude"],
    providerStatus: [
      { name: "codex", available: true, enabled: true, version: "codex-cli 0.145.0" },
      { name: "claude", available: true, enabled: true, version: "2.1.258 (Claude Code)" }
    ]
  }),
  fetchModelCatalog: async (refresh: boolean) => {
    captured.catalogFetches.push(refresh);
    return {
      refreshed: refresh,
      providers: [
        {
          provider: "claude",
          available: true,
          version: "2.1.258 (Claude Code)",
          path: "/usr/local/bin/claude",
          models: [
            { id: "fable", label: "Fable (latest)", source: "alias" },
            { id: "opus", label: "Opus (latest)", source: "alias" },
            { id: "claude-fable-5-1", label: "Claude Fable 5.1", source: "binary" }
          ],
          reasoning: { control: "effort", levels: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }, { id: "xhigh", label: "Extra high" }, { id: "max", label: "Max" }] },
          defaults: { model: "claude-fable-5-1", reasoning: "xhigh", source: "~/.claude/settings.json" },
          allowsCustomModel: true,
          discoveredAt: new Date().toISOString(),
          notes: []
        },
        {
          provider: "codex",
          available: true,
          version: "codex-cli 0.145.0",
          path: "/opt/homebrew/bin/codex",
          models: [
            { id: "gpt-5.6-sol", label: "GPT-5.6-Sol", source: "catalog", reasoningLevels: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultReasoning: "low",
              speedTiers: [{ id: "fast", label: "Fast", description: "2x speed, increased usage" }, { id: "ultrafast", label: "Ultrafast", description: "The fastest available responses." }] },
            { id: "gpt-5.5", label: "GPT-5.5", source: "catalog", reasoningLevels: ["low", "medium", "high", "xhigh"], defaultReasoning: "medium", speedTiers: [{ id: "fast", label: "Fast" }] },
            { id: "gpt-reserve", label: "GPT-Reserve", source: "catalog", hidden: true, reasoningLevels: ["medium"] }
          ],
          reasoning: { control: "model_reasoning_effort", levels: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }, { id: "xhigh", label: "Extra high" }, { id: "max", label: "Max" }, { id: "ultra", label: "Ultra" }] },
          defaults: { model: "gpt-5.6-sol", reasoning: "medium", source: "~/.codex/config.toml" },
          allowsCustomModel: true,
          discoveredAt: new Date().toISOString(),
          notes: ["Catalog from codex debug models."]
        },
        ...(captured.antigravityModels ? [{
          provider: "antigravity",
          available: true,
          version: "1.5.27",
          path: "/usr/local/bin/agy",
          models: captured.antigravityModels,
          reasoning: null,
          defaults: { model: null, reasoning: null, source: null },
          allowsCustomModel: true,
          discoveredAt: new Date().toISOString(),
          notes: []
        }] : [])
      ]
    };
  },
  uploadDocumentImage: async (_blob: Blob, meta: Record<string, unknown>) => {
    captured.imageUploads.push(meta);
    const index = Number(meta.index);
    return { index, path: `/tmp/images/img-${index}.png`, url: `/api/ai/images/img-${index}.png`, mime: "image/png", width: meta.width ?? null, height: meta.height ?? null, altText: meta.altText ?? null, context: meta.context ?? null, paragraphIndex: meta.paragraphIndex ?? null };
  },
  fetchImageAsBase64: async () => "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  RunGoneError: runs.Gone,
  stopWordRun: async (runId: string) => { captured.stops.push(runId); runs.stopped.get(runId)?.(); },
  awaitWordRun: async (runId: string) => {
    const pending = runs.results.get(runId);
    if (!pending) throw new runs.Gone("Writer has no record of this run.");
    return pending;
  },
  steerRun: async (runId: string, text: string) => {
    captured.steers.push({ runId, text });
    return captured.steerOk ? { ok: true } : { ok: false, reason: "not-steerable" };
  },
  requestWordSuggestions: async (request: WordLiveSuggestionRequest, options: { signal?: AbortSignal; onAccepted?: () => void } = {}) => {
    captured.requests.push(request);
    if (request.instruction.startsWith("Stoppable:")) {
      // A detached run that stages one suggestion, then runs until it is stopped and answers with what it kept.
      options.onAccepted?.();
      await new Promise<void>((resolve) => runs.stopped.set(request.runId!, resolve));
      const kept: AiSuggestion = { id: "kept-1", title: "Kept after Stop", original: ORIGINAL, replacement: REPLACEMENT, rationale: "Proposed before the stop.", confidence: 0.8, target: "global", range: null, status: "pending" };
      return {
        ai: { message: "Stopped. The 1 suggestion proposed before you stopped is kept.", provider: request.provider, suggestions: [kept], agentSessionId: null, activity: [] },
        session: { id: "word-session" },
        sessionReused: false
      } as unknown as Awaited<ReturnType<typeof import("../src/word/writerClient").requestWordSuggestions>>;
    }
    if (request.instruction.startsWith("Held")) {
      // Runs until the test lets it end.
      await new Promise<void>((resolve) => runs.held.push(resolve));
      if (request.instruction.startsWith("HeldUndelivered:")) {
        // Its agent never read what was sent into it: the messages come back.
        return {
          ai: { message: "Done.", provider: request.provider, suggestions: [], undeliveredSteers: captured.steers.filter((steer) => steer.runId === request.runId).map((steer) => steer.text) },
          session: { id: "session-1", name: "doc", revision: 1, pendingSuggestions: 0 },
          sessionReused: true
        } as unknown as Awaited<ReturnType<typeof import("../src/word/writerClient").requestWordSuggestions>>;
      }
    }
    if (request.instruction.startsWith("Slow:")) {
      // A request that takes a while, so a second message can be typed meanwhile.
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 200);
        options.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); }, { once: true });
      });
    }
    if (request.instruction.startsWith("Figure:")) {
      const image = request.documentImages?.[0];
      const suggestion: AiSuggestion = {
        id: `img-${captured.requests.length}`,
        kind: "image",
        image: { index: 0, path: "/tmp/images/new-figure.png", url: "/api/ai/images/new-figure.png", mime: "image/png", originalUrl: image?.url ?? null },
        title: "Sharper schematic",
        original: "[Image 1] Figure 1 schematic",
        replacement: "",
        rationale: "Regenerated at print resolution.",
        confidence: 0.8,
        target: "global",
        range: null,
        status: "pending"
      };
      return {
        ai: { message: "Replaced the schematic.", provider: request.provider, suggestions: [suggestion], agentSessionId: null, activity: [] },
        session: { id: "word-session", name: "Aims.docx", title: "Aims", sourceDocumentId: "word-live:aims.docx", documentText: request.documentText, documentHtmlLength: 0, revision: 1, suggestions: [suggestion], chatMessages: [], updatedAt: new Date().toISOString() },
        sessionReused: false
      };
    }
    if (request.instruction.startsWith("NewFigure:")) {
      const suggestion: AiSuggestion = {
        id: `fig-${captured.requests.length}`,
        kind: "image",
        image: { action: "insert", index: null, path: "/tmp/images/chart.png", url: "/api/ai/images/chart.png", mime: "image/png", caption: "Figure 2. Accessibility by cell type." },
        title: "Add an accessibility chart",
        original: ORIGINAL,
        replacement: "",
        rationale: "Shows the claim.",
        confidence: 0.8,
        target: "global",
        range: null,
        status: "pending"
      };
      return {
        ai: { message: "Added a chart.", provider: request.provider, suggestions: [suggestion], agentSessionId: null, activity: [] },
        session: { id: "word-session", name: "Aims.docx", title: "Aims", sourceDocumentId: "word-live:aims.docx", documentText: request.documentText, documentHtmlLength: 0, revision: 1, suggestions: [suggestion], chatMessages: [], updatedAt: new Date().toISOString() },
        sessionReused: false
      } as unknown as Awaited<ReturnType<typeof import("../src/word/writerClient").requestWordSuggestions>>;
    }
    if (request.instruction.startsWith("Table:")) {
      const table = request.documentTables?.[0];
      const rows = table ? [...table.rows.map((row) => [...row]), ["Travel", "$5,000"]] : [];
      const suggestion: AiSuggestion = {
        id: `tbl-${captured.requests.length}`,
        kind: "table",
        table: { action: "replace", index: 0, rows, before: table?.rows ?? null },
        title: "Add travel to the budget",
        original: "[Table 1] 2×2",
        replacement: "",
        rationale: "Travel was missing.",
        confidence: 0.8,
        target: "global",
        range: null,
        status: "pending"
      };
      return {
        ai: { message: "Added a travel row.", provider: request.provider, suggestions: [suggestion], agentSessionId: null, activity: [] },
        session: { id: "word-session", name: "Aims.docx", title: "Aims", sourceDocumentId: "word-live:aims.docx", documentText: request.documentText, documentHtmlLength: 0, revision: 1, suggestions: [suggestion], chatMessages: [], updatedAt: new Date().toISOString() },
        sessionReused: false
      } as unknown as Awaited<ReturnType<typeof import("../src/word/writerClient").requestWordSuggestions>>;
    }
    if (request.instruction.startsWith("Sections:")) {
      const first: AiSuggestion = { id: `g-${captured.requests.length}-1`, ref: "S1", title: "Tighten the opening claim", original: ORIGINAL, replacement: REPLACEMENT, rationale: "Removes hedging.", confidence: 0.8, target: request.mode, range: null, status: "pending" };
      const second: AiSuggestion = { id: `g-${captured.requests.length}-2`, ref: "S2", title: "Sharpen the innovation claim", original: SIGNIFICANCE_TWO_SENTENCES, replacement: "regulatory variation shapes disease risk. Its mechanisms remain poorly understood", rationale: "Direct.", confidence: 0.7, target: request.mode, range: null, status: "pending" };
      const third: AiSuggestion = { id: `g-${captured.requests.length}-3`, ref: "S3", title: "Note on pitfalls", original: "Potential pitfalls include batch effects", replacement: "Potential pitfalls include batch effects", rationale: "Consider naming the mitigation.", confidence: 0.6, target: request.mode, range: null, status: "pending", commentOnly: true };
      return {
        ai: { message: "## Significance\nTwo claims were softer than the data supports.\n[S1]\n[S2]\n## Approach\n[S3]", provider: request.provider, suggestions: [first, second, third] },
        session: { id: "word-session", name: "Aims.docx", title: "Aims", sourceDocumentId: "word-live:aims.docx", documentText: request.documentText, documentHtmlLength: 0, features: {}, importMessages: [], suggestions: [first, second, third], pendingSuggestions: 3, updatedAt: "" },
        sessionReused: false
      };
    }
    const suggestion: AiSuggestion = {
      id: `s-${captured.requests.length}`,
      title: request.focus ? "Tighten the opening claim, keeping the citation" : "Tighten the opening claim",
      original: ORIGINAL,
      replacement: request.focus ? `${REPLACEMENT} [1]` : REPLACEMENT,
      rationale: "Removes hedging and filler.",
      confidence: 0.82,
      target: request.mode,
      range: null,
      status: "pending",
      ...(request.focus ? { revises: request.focus.suggestionId, ref: "S2" } : {})
    };
    if (request.instruction.startsWith("Undelivered:")) {
      return {
        ai: { message: "Done.", provider: request.provider, suggestions: [], undeliveredSteers: ["then do the next page"] },
        session: { id: "session-1", name: "doc", revision: 1, pendingSuggestions: 0 },
        sessionReused: true
      } as unknown as Awaited<ReturnType<typeof import("../src/word/writerClient").requestWordSuggestions>>;
    }
    return {
      ai: {
        message: "Staged one edit near your caret.",
        provider: request.provider,
        suggestions: [suggestion],
        modelOptions: request.modelOptions ?? null,
        agentSessionId: `sess-${request.provider}-1`,
        activity: [
          { at: new Date().toISOString(), kind: "status", summary: "The Claude Code agent is starting" },
          { at: new Date().toISOString(), kind: "tool", tool: "mcp__writer__writer_read_context", summary: "Reading the paragraph at the caret" },
          { at: new Date().toISOString(), kind: "tool", tool: "mcp__writer__writer_stage_suggestions", summary: "Staging 1 suggestion" }
        ]
      },
      session: { id: "word-session", name: "Aims.docx", title: "Aims", sourceDocumentId: "word-live:aims.docx", documentText: request.documentText, documentHtmlLength: 0, features: {}, importMessages: [], suggestions: [suggestion], pendingSuggestions: 1, updatedAt: "" },
      sessionReused: false
    };
  },
  pushWordContext: async (update: unknown) => {
    captured.contextPushes.push(update);
    return { adopted: true, sessionId: "word-session", revision: 1, pendingSuggestions: 0 };
  },
  appendSessionChat: async (messages: WriterChatMessage[]) => {
    captured.chat.push(...messages);
  },
  fetchSessionSuggestions: async () => {
    if (!sessionFetch.hold) {
      return { sessionId: "word-session", revision: 1, suggestions: [] };
    }
    sessionFetch.hold = false;
    return new Promise((resolve) => {
      sessionFetch.release = resolve;
    });
  },
  updateSuggestionStatus: async (id: string, status: string, context: { decisionNote?: string } = {}) => {
    captured.statusUpdates.push({ id, status, note: context.decisionNote });
  },
  subscribeWriterEvents: (handlers: { onSessionUpdated?: () => void; onAiProgress?: (progress: unknown, queue: unknown[]) => void; onConversationUpdated?: (tag: string, rev: number) => void; onConnection?: (connected: boolean) => void }) => {
    sessionFetch.onUpdated = handlers.onSessionUpdated ?? null;
    sessionFetch.onProgress = handlers.onAiProgress ?? null;
    sessionFetch.onConversationUpdated = handlers.onConversationUpdated ?? null;
    sessionFetch.onConnection = handlers.onConnection ?? null;
    return () => undefined;
  },
  uploadAttachment: async (file: File) => {
    if (file.name.startsWith("slow-")) {
      await new Promise<void>((resolve) => { captured.releaseUpload = resolve; });
    }
    return { name: file.name, path: `/tmp/attachments/${file.name}`, text: "Reference text extracted from the file.", truncated: false };
  }
}));

vi.setConfig({ testTimeout: 20_000 });

let mock: MockWordHost;
let stopConversationEvents: (() => void) | null = null;

beforeEach(async () => {
  const { ConversationStore, onConversationChange } = await import("../server/conversation-store");
  const { conversationTag } = await import("../src/conversationSync");
  conversations.store?.close();
  conversations.store = new ConversationStore(":memory:");
  // As the sidecar does: every write and reset is announced to the panes, by the key's tag.
  stopConversationEvents?.();
  stopConversationEvents = onConversationChange((key, rev) => queueMicrotask(() => sessionFetch.onConversationUpdated?.(conversationTag(key), rev)));
  conversations.writes = 0;
  captured.requests = [];
  captured.steers = [];
  captured.stops = [];
  runs.results.clear();
  runs.stopped.clear();
  runs.held.length = 0;
  captured.steerOk = true;
  captured.imageUploads = [];
  captured.contextPushes = [];
  captured.statusUpdates = [];
  captured.chat = [];
  captured.catalogFetches = [];
  captured.antigravityModels = null;
  window.localStorage.clear();
  mock = new MockWordHost({
    paragraphs: sampleGrantDocument(),
    documentName: "Aims.docx",
    viewport: { pageChars: 700, visibleChars: 600 }
  }).install();
});

afterEach(() => {
  cleanup();
  mock.uninstall();
});

async function renderPane() {
  const { App } = await import("../src/word/App");
  const view = render(<App />);
  await waitFor(() => expect(screen.getByTitle("Connected to Microsoft Word.")).toBeInTheDocument());
  await waitFor(() => expect(screen.getByText("Aims.docx")).toBeInTheDocument());
  await waitFor(() => expect(captured.catalogFetches.length).toBeGreaterThan(0));
  return view;
}

function send(text: string) {
  fireEvent.change(screen.getByLabelText("Instruction for Writer"), { target: { value: text } });
  fireEvent.click(screen.getByLabelText(/^Send to Writer \(⌘↩\)$|^Send now, into the running turn/));
}

describe("Word task pane", () => {
  it("shows where the author is and follows the selection live", async () => {
    await renderPane();
    expect(screen.getByText("Paragraph 1 of 15")).toBeInTheDocument();
    expect(screen.getByText("Specific Aims")).toBeInTheDocument();
    expect(screen.getByText("Nothing selected")).toBeInTheDocument();

    const sentence = "Our central hypothesis is that transient accessibility states precede lineage commitment.";
    act(() => {
      mock.selectText(sentence);
    });
    await waitFor(() => expect(screen.getByText("11 words selected")).toBeInTheDocument());
    expect(screen.getByText("Paragraph 3 of 15")).toBeInTheDocument();
    expect(screen.getByText(/Selection · 11 words/)).toBeInTheDocument();

    act(() => {
      const index = mock.text.indexOf("Using the model");
      mock.setSelection(index, index);
    });
    await waitFor(() => expect(screen.getByText("Aim 2. Model enhancer–promoter coupling.")).toBeInTheDocument());
    expect(screen.getByText("Paragraph 7 of 15")).toBeInTheDocument();
    expect(screen.getByText(/Viewing page/)).toBeInTheDocument();
  });

  it("shares the window state with the sidecar", async () => {
    await renderPane();
    await waitFor(() => expect(captured.contextPushes.length).toBeGreaterThan(0), { timeout: 4_000 });
    const push = captured.contextPushes[0] as { documentName: string; documentText: string | null; adopt: boolean; hostContext: { cursor: { paragraphIndex: number }; documentLength: number } };
    expect(push.documentName).toBe("Aims.docx");
    expect(push.documentText).toBe(mock.text);
    expect(push.adopt).toBe(true);
    expect(push.hostContext.cursor.paragraphIndex).toBe(0);
    expect(push.hostContext.documentLength).toBe(mock.text.length);
    await waitFor(() => expect(screen.getByText("agents")).toBeInTheDocument());
  });

  it("records what was sent in the conversation and applies the reply as a tracked change", async () => {
    await renderPane();
    act(() => {
      mock.selectText(ORIGINAL);
    });
    await waitFor(() => expect(screen.getByText(/Selection · 23 words/)).toBeInTheDocument());

    send("Tighten this.");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    const request = captured.requests[0];
    expect(request.mode).toBe("selection");
    expect(request.selection?.text).toBe(ORIGINAL);
    expect(request.documentText).toBe(mock.text);
    expect(request.documentName).toBe("Aims.docx");
    expect(request.hostContext?.cursor?.paragraphIndex).toBe(1);
    expect(request.hostContext?.section?.heading).toBe("Specific Aims");
    expect(request.hostContext?.viewport).not.toBeNull();
    expect(request.hostContext?.outline.length).toBeGreaterThan(3);
    expect(request.modelOptions).toBeUndefined();

    // The author's turn shows the instruction and exactly what went out.
    expect(screen.getByText("Tighten this.")).toBeInTheDocument();
    const sent = screen.getByText(/Sent Selection · 23 words/);
    expect(sent.textContent).toContain("Claude Code");
    expect(sent.textContent).toContain("Claude Fable 5.1 (default)");
    fireEvent.click(sent);
    expect(screen.getByText(/23 words \(\d+ chars, offsets/)).toBeInTheDocument();
    expect(screen.getByText(/caret ¶ 2 of 15/)).toBeInTheDocument();

    await waitFor(() => expect(screen.getByText("Tighten the opening claim")).toBeInTheDocument());
    expect(screen.getByText("Staged one edit near your caret.")).toBeInTheDocument();
    expect(screen.getByText("1 pending")).toBeInTheDocument();
    // The tool-call trail is part of the reply.
    const trail = screen.getByText("2 tool calls · 1 read · 1 staging call");
    fireEvent.click(trail);
    expect(screen.getByText(/Reading the paragraph at the caret/)).toBeInTheDocument();
    expect(screen.getByText(/Staging 1 suggestion/)).toBeInTheDocument();
    expect(captured.chat.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(captured.chat[0].content).toContain("[Word pane sent Selection · 23 words");

    fireEvent.click(screen.getByTitle("Replace the text as a Word tracked change"));
    await waitFor(() => expect(mock.text).toContain(REPLACEMENT));
    expect(mock.trackedChanges.length).toBeGreaterThan(0);
    expect(mock.changeTrackingMode).toBe("Off");
    await waitFor(() => expect(screen.getByText(/applied in the document/)).toBeInTheDocument());
    await waitFor(() => expect(captured.statusUpdates).toEqual([{ id: "s-1", status: "accepted", note: "Applied in Word as a tracked change" }]));
    expect(screen.getByText("Nothing pending")).toBeInTheDocument();

    // The applied card still holds the full proposed change for later reference.
    expect(screen.queryByText(REPLACEMENT)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Show change/ }));
    expect(screen.getByText("Tighten the opening claim")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Copy original/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Copy revised/ })).toBeInTheDocument();
    const handledCard = screen.getByLabelText("Handled suggestion: Tighten the opening claim");
    expect(handledCard.textContent).toContain("actually");
    expect(handledCard.textContent).toContain("key determinant");
    fireEvent.click(screen.getByRole("button", { name: /Hide change/ }));
    expect(screen.queryByRole("button", { name: /Copy original/ })).not.toBeInTheDocument();
    expect(screen.getByText(/Applied as a tracked change/)).toBeInTheDocument();
  });

  it("previews a change longer than a sentence in its paragraph, as the paragraph would read after Apply, on every such card at once", async () => {
    await renderPane();
    send("Sections: review the aims.");
    await waitFor(() => expect(screen.getByText("Tighten the opening claim")).toBeInTheDocument());
    const oneSentence = screen.getByLabelText("Suggestion: Tighten the opening claim");
    const twoSentences = screen.getByLabelText("Suggestion: Sharpen the innovation claim");
    const advisory = screen.getByLabelText("Suggestion: Note on pitfalls");
    const previewOf = (card: HTMLElement) => within(card).queryByRole("group", { name: "The paragraph as it would read after this change" });
    // A change within one sentence reads well enough in its card; an advisory note changes no text.
    expect(within(oneSentence).queryByRole("button", { name: /Preview paragraph/ })).toBeNull();
    expect(within(advisory).queryByRole("button", { name: /Preview paragraph/ })).toBeNull();
    expect(previewOf(twoSentences)).toBeNull();

    fireEvent.click(within(twoSentences).getByRole("button", { name: /Preview paragraph/ }));
    const paragraphOf = (passage: string) => mock.paragraphs.find((entry) => entry.text.includes(passage))!.text;
    const replacement = "regulatory variation shapes disease risk. Its mechanisms remain poorly understood";
    expect(previewOf(twoSentences)!.textContent).toBe(paragraphOf(SIGNIFICANCE_TWO_SENTENCES).replace(SIGNIFICANCE_TWO_SENTENCES, replacement));
    expect(within(previewOf(twoSentences)!).getByText(replacement).closest("mark")).not.toBeNull();
    // The switch opens no preview on a one-sentence card.
    expect(previewOf(oneSentence)).toBeNull();
    // Previewing changes nothing in the document; the switch is remembered.
    expect(mock.text).toContain(SIGNIFICANCE_TWO_SENTENCES);
    expect(window.localStorage.getItem("nebula-writer:paragraph-preview")).toBe("1");

    fireEvent.click(within(twoSentences).getByRole("button", { name: /Hide paragraph/ }));
    expect(previewOf(twoSentences)).toBeNull();
    expect(within(twoSentences).getByRole("button", { name: /Preview paragraph/ })).toBeInTheDocument();
  });

  it("reverts an applied suggestion from its card: the original comes back and the card is pending again", async () => {
    await renderPane();
    send("Review the document.");
    await waitFor(() => expect(screen.getByText("Tighten the opening claim")).toBeInTheDocument());
    fireEvent.click(screen.getByTitle("Replace the text as a Word tracked change"));
    await waitFor(() => expect(mock.text).toContain(REPLACEMENT));
    await waitFor(() => expect(screen.getByText("Nothing pending")).toBeInTheDocument());

    expect(mock.trackedChanges.length).toBeGreaterThan(0);
    const editsBefore = mock.edits.length;

    fireEvent.click(screen.getByRole("button", { name: /Revert/ }));
    await waitFor(() => expect(mock.text).toContain(ORIGINAL));
    expect(mock.text).not.toContain(REPLACEMENT);
    // Its tracked changes were rejected, not answered with new ones.
    expect(mock.trackedChanges).toEqual([]);
    expect(mock.edits.length - editsBefore).toBeGreaterThan(0);
    await waitFor(() => expect(screen.getByText("1 pending")).toBeInTheDocument());
    expect(screen.getByText("reverted")).toBeInTheDocument();
    await waitFor(() => expect(captured.statusUpdates.map((update) => update.status)).toEqual(["accepted", "pending"]));
    expect(captured.statusUpdates[1].note).toBe("Applied, then reverted in Word");

    // The next turn tells the agent what happened to it.
    send("Next.");
    await waitFor(() => expect(captured.requests.length).toBe(2));
    const decisions = captured.requests[1].conversation?.flatMap((turn) => turn.decisions ?? []) ?? [];
    expect(decisions).toContainEqual(expect.objectContaining({ title: "Tighten the opening claim", status: "pending", note: "applied, then reverted by the user" }));
  });

  it("comments on a change after applying or reverting it, and tells the AI where it stands", async () => {
    await renderPane();
    send("Review the document.");
    await waitFor(() => expect(screen.getByText("Tighten the opening claim")).toBeInTheDocument());
    fireEvent.click(screen.getByTitle("Replace the text as a Word tracked change"));
    await waitFor(() => expect(screen.getByRole("button", { name: /Revert/ })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /^Comment$/ }));
    fireEvent.change(screen.getByLabelText("Your note about this change"), { target: { value: "Why this wording?" } });
    fireEvent.click(screen.getByLabelText("Send this note about the change"));
    await waitFor(() => expect(captured.requests.length).toBe(2));
    expect(captured.requests[1].focus).toMatchObject({ title: "Tighten the opening claim", decision: "applied" });
  });

  it("does not take a reply fetched before a revert landed for another person's decision", async () => {
    await renderPane();
    send("Review the document.");
    await waitFor(() => expect(screen.getByText("Tighten the opening claim")).toBeInTheDocument());
    fireEvent.click(screen.getByTitle("Replace the text as a Word tracked change"));
    await waitFor(() => expect(screen.getByRole("button", { name: /Revert/ })).toBeInTheDocument());

    // A refresh goes out while the sidecar still says accepted; its reply arrives after the revert.
    sessionFetch.hold = true;
    act(() => sessionFetch.onUpdated?.());
    await waitFor(() => expect(sessionFetch.release).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /Revert/ }));
    await waitFor(() => expect(screen.getByText("reverted")).toBeInTheDocument());
    await act(async () => {
      sessionFetch.release?.({ sessionId: "word-session", revision: 1, suggestions: [{ id: "s-1", status: "accepted", decidedBy: "Word" }] });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(screen.getByRole("button", { name: /^Comment$/ })).toBeInTheDocument();
    expect(screen.queryByText(/decided in Writer/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Comment$/ }));
    fireEvent.change(screen.getByLabelText("Your note about this change"), { target: { value: "Try again, keep the hedge." } });
    fireEvent.click(screen.getByLabelText("Send this note about the change"));
    await waitFor(() => expect(captured.requests.length).toBe(2));
    expect(captured.requests[1].focus?.decision).toBe("reverted");
  });

  it("reverts with a new edit once the tracked change was accepted in Word", async () => {
    await renderPane();
    send("Review the document.");
    await waitFor(() => expect(screen.getByText("Tighten the opening claim")).toBeInTheDocument());
    fireEvent.click(screen.getByTitle("Replace the text as a Word tracked change"));
    await waitFor(() => expect(mock.text).toContain(REPLACEMENT));
    await waitFor(() => expect(screen.getByRole("button", { name: /Revert/ })).toBeInTheDocument());
    for (const change of mock.trackedChangeItems(0, mock.text.length)) {
      change.accept();
    }
    expect(mock.trackedChanges).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: /Revert/ }));
    await waitFor(() => expect(mock.text).toContain(ORIGINAL));
    expect(mock.text).not.toContain(REPLACEMENT);
    expect(mock.trackedChanges.length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.getByText("1 pending")).toBeInTheDocument());
  });

  it("returns a card to pending without editing when the change was already undone in Word", async () => {
    await renderPane();
    send("Review the document.");
    await waitFor(() => expect(screen.getByText("Tighten the opening claim")).toBeInTheDocument());
    fireEvent.click(screen.getByTitle("Replace the text as a Word tracked change"));
    await waitFor(() => expect(screen.getByRole("button", { name: /Revert/ })).toBeInTheDocument());
    for (const change of mock.trackedChangeItems(0, mock.text.length)) {
      change.reject();
    }
    expect(mock.text).toContain(ORIGINAL);
    const edits = mock.edits.length;

    fireEvent.click(screen.getByRole("button", { name: /Revert/ }));
    await waitFor(() => expect(screen.getByText("reverted")).toBeInTheDocument());
    expect(mock.edits.length).toBe(edits);
    expect(mock.text).toContain(ORIGINAL);
  });

  it("shows suggestions finished mid-turn as previews, and the checked cards when the turn ends", async () => {
    await renderPane();
    send("Slow: review the document.");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    const draft = { id: "d-1", ref: "S1", title: "Draft title here", original: ORIGINAL, replacement: REPLACEMENT, rationale: "Shorter.", confidence: 0.8, target: "global", status: "pending" };
    const progress = { provider: "claude", stage: "Writing suggestion 1: Draft title here", runId: captured.requests[0].runId, passIndex: null, passTotal: null, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), timeoutMs: null, drafts: [draft] };
    act(() => sessionFetch.onProgress?.(progress, [progress]));
    const preview = await screen.findByLabelText("Draft suggestion: Draft title here");
    expect(preview.textContent).toContain("drafting…");
    expect(within(preview).queryByRole("button", { name: /Apply/ })).not.toBeInTheDocument();

    await waitFor(() => expect(screen.getByText("Tighten the opening claim")).toBeInTheDocument(), { timeout: 3000 });
    expect(screen.queryByLabelText("Draft suggestion: Draft title here")).not.toBeInTheDocument();
  });

  it("runs several agents at once: each its own reply, progress and Stop, and each told what the others do", async () => {
    await renderPane();
    send("Stoppable: tighten the aims");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    await waitFor(() => expect(screen.getByLabelText("Stop the request")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Instruction for Writer"), { target: { value: "Stoppable: fix the methods" } });
    fireEvent.click(screen.getByLabelText("Start another agent (⌥⌘↩)"));
    await waitFor(() => expect(captured.requests.length).toBe(2));
    const [first, second] = captured.requests;
    expect(first.runId).not.toBe(second.runId);
    expect(first.parallelWork).toBeUndefined();
    expect(second.parallelWork).toEqual([{ instruction: "Stoppable: tighten the aims", scope: expect.any(String) }]);
    expect(second.agentSessionId).toBeUndefined();
    expect((second as { record?: { parallel?: boolean } }).record?.parallel).toBe(true);
    await waitFor(() => expect(screen.getByLabelText("Stop all 2 agents")).toBeInTheDocument());
    expect(screen.getAllByLabelText("Stop this agent")).toHaveLength(2);

    // Progress lands on the reply of the run it belongs to.
    const now = new Date().toISOString();
    const secondStage = { provider: "codex", stage: "Reading the Methods", runId: second.runId, passIndex: null, passTotal: null, startedAt: now, updatedAt: now, timeoutMs: null };
    act(() => sessionFetch.onProgress?.(secondStage, [secondStage]));
    const replies = () => screen.getAllByLabelText("Writer reply");
    await waitFor(() => expect(replies()[1].textContent).toContain("Reading the Methods"));
    expect(replies()[0].textContent).not.toContain("Reading the Methods");

    // "Add to this" on the first reply: the next message goes into that run, not the latest.
    fireEvent.click(within(replies()[0]).getByText("Add to this"));
    expect(within(replies()[0]).getByText("Adding to this")).toBeInTheDocument();
    send("also keep the citation");
    await waitFor(() => expect(captured.steers).toHaveLength(1));
    expect(captured.steers[0].runId).toBe(first.runId);

    // Stop one agent: the other keeps running.
    fireEvent.click(within(replies()[1]).getByLabelText("Stop this agent"));
    await waitFor(() => expect(captured.stops).toEqual([second.runId]));
    await waitFor(() => expect(screen.getByLabelText("Stop the request")).toBeInTheDocument());
    expect(screen.queryByLabelText("Stop this agent")).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Stop the request"));
    await waitFor(() => expect(captured.stops).toEqual([second.runId, first.runId]));
    await waitFor(() => expect(screen.queryByLabelText("Stop the request")).not.toBeInTheDocument());
  });

  it("starts another agent with ⌥⌘↩ while one runs", async () => {
    await renderPane();
    send("Stoppable: review the aims");
    await waitFor(() => expect(screen.getByLabelText("Stop the request")).toBeInTheDocument());
    const box = screen.getByLabelText("Instruction for Writer");
    fireEvent.change(box, { target: { value: "Stoppable: review the budget justification" } });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true, altKey: true });
    await waitFor(() => expect(captured.requests.length).toBe(2));
    expect(captured.steers).toHaveLength(0);
    expect(captured.requests[1].parallelWork?.[0]?.instruction).toBe("Stoppable: review the aims");
    fireEvent.click(screen.getByLabelText("Stop all 2 agents"));
    await waitFor(() => expect(captured.stops).toHaveLength(2));
  });

  it("runs alongside other requests, showing only its own run's progress and drafts", async () => {
    await renderPane();
    send("Slow: review the document.");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    const ownRun = captured.requests[0].runId;
    const now = new Date().toISOString();
    const other = { id: "x-1", ref: "S1", title: "Someone else's draft", original: ORIGINAL, replacement: REPLACEMENT, rationale: "Elsewhere.", confidence: 0.8, target: "global", status: "pending" };
    const otherRun = { provider: "claude", stage: "Writing suggestion 1: Someone else's draft", requestedBy: "Google Docs", runId: "another-run", passIndex: null, passTotal: null, startedAt: now, updatedAt: now, timeoutMs: null, drafts: [other] };
    const ownStage = { provider: "codex", stage: "Reading the draft", runId: ownRun, passIndex: null, passTotal: null, startedAt: now, updatedAt: now, timeoutMs: null };
    // Another document's run reports while this one runs: nothing of it shows here, and nothing waits.
    act(() => sessionFetch.onProgress?.(otherRun, [otherRun, ownStage]));
    expect(screen.queryByLabelText("Draft suggestion: Someone else's draft")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Someone else's draft");
    expect(document.body.textContent).not.toContain("Waiting for another");
    expect(document.querySelector(".wp-turn-text.quiet")?.textContent).toContain("Reading the draft");

    const own = { ...other, id: "d-1", title: "Own draft" };
    const ownDrafting = { ...ownStage, stage: "Writing suggestion 1: Own draft", drafts: [own] };
    act(() => sessionFetch.onProgress?.(ownDrafting, [otherRun, ownDrafting]));
    expect(await screen.findByLabelText("Draft suggestion: Own draft")).toBeInTheDocument();
    // The other run ending changes nothing here.
    act(() => sessionFetch.onProgress?.(null, [ownDrafting]));
    expect(screen.getByLabelText("Draft suggestion: Own draft")).toBeInTheDocument();
    // A later update without drafts clears them rather than keeping stale ones.
    const thinking = { ...ownStage, stage: "Thinking" };
    act(() => sessionFetch.onProgress?.(thinking, [thinking]));
    await waitFor(() => expect(screen.queryByLabelText("Draft suggestion: Own draft")).not.toBeInTheDocument());
  });

  it("sends the writing style, General academic unless another is chosen", async () => {
    await renderPane();
    expect((screen.getByLabelText("Writing style") as HTMLSelectElement).value).toBe("general");
    fireEvent.change(screen.getByLabelText("Writing style"), { target: { value: "nih" } });
    send("Review the document.");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    expect(captured.requests[0].writingStyle).toBe("nih");
  });

  it("sends the opt-in number of parallel drafts, and none when it is off", async () => {
    await renderPane();
    fireEvent.click(screen.getByLabelText("Settings & diagnostics"));
    expect((screen.getByLabelText("Alternative drafts") as HTMLSelectElement).value).toBe("1");
    send("Review the document.");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    expect(captured.requests[0]).not.toHaveProperty("parallelDrafts");

    fireEvent.change(screen.getByLabelText("Alternative drafts"), { target: { value: "3" } });
    send("Review it again.");
    await waitFor(() => expect(captured.requests.length).toBe(2));
    expect(captured.requests[1].parallelDrafts).toBe(3);
  });

  it("offers the speed tiers the Codex model has, sends the chosen one, and drops a tier the next model lacks", async () => {
    await renderPane();
    fireEvent.change(screen.getByLabelText("AI provider"), { target: { value: "codex" } });
    // The CLI default (GPT-5.6-Sol) offers Ultrafast; Fast is Writer's default.
    await waitFor(() => expect(screen.getByRole("option", { name: "Ultrafast" })).toBeInTheDocument());
    expect((screen.getByLabelText("Speed") as HTMLSelectElement).value).toBe("");
    fireEvent.change(screen.getByLabelText("Speed"), { target: { value: "ultrafast" } });

    send("Review the document.");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    expect(captured.requests[0].modelOptions).toEqual({ model: null, reasoning: null, speed: "ultrafast" });
    await waitFor(() => expect(screen.getByText(/Sent Whole document/).textContent).toContain("Ultrafast"));

    // GPT-5.5 has no Ultrafast: the choice falls back to the default.
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "gpt-5.5" } });
    await waitFor(() => expect(screen.queryByRole("option", { name: "Ultrafast" })).not.toBeInTheDocument());
    expect((screen.getByLabelText("Speed") as HTMLSelectElement).value).toBe("");
    // Claude's catalog has no speed tiers, so there is no Speed menu.
    fireEvent.change(screen.getByLabelText("AI provider"), { target: { value: "claude" } });
    await waitFor(() => expect(screen.queryByLabelText("Speed")).not.toBeInTheDocument());
  });

  it("asks again for a model list that came back empty, until the models arrive", async () => {
    // agy could not reach Google when the sidecar listed its models.
    captured.antigravityModels = [];
    await renderPane();
    fireEvent.change(screen.getByLabelText("AI provider"), { target: { value: "antigravity" } });
    expect(screen.queryByRole("option", { name: "Gemini 4 Carbon (High)" })).not.toBeInTheDocument();
    const before = captured.catalogFetches.length;

    // Back online: the next ask (here, the pane coming back into focus) lists them.
    captured.antigravityModels = [{ id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", source: "catalog" }];
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(screen.getByRole("option", { name: "Gemini 4 Carbon (High)" })).toBeInTheDocument());
    // An ordinary ask: the sidecar keeps the lists it has and lists an empty one again.
    expect(captured.catalogFetches.slice(before)).toEqual([false]);

    // A full list is not asked for again.
    act(() => { window.dispatchEvent(new Event("focus")); });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(captured.catalogFetches.length).toBe(before + 1);
  });

  it("asks again on its own for an empty model list, less often each time", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      captured.antigravityModels = [];
      await renderPane();
      const before = captured.catalogFetches.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(29_000); });
      expect(captured.catalogFetches.length).toBe(before);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
      expect(captured.catalogFetches.length).toBe(before + 1);
      // Still empty: the next ask waits a minute.
      await act(async () => { await vi.advanceTimersByTimeAsync(45_000); });
      expect(captured.catalogFetches.length).toBe(before + 1);
      captured.antigravityModels = [{ id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", source: "catalog" }];
      await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
      expect(captured.catalogFetches.length).toBe(before + 2);
      fireEvent.change(screen.getByLabelText("AI provider"), { target: { value: "antigravity" } });
      expect(screen.getByRole("option", { name: "Gemini 4 Carbon (High)" })).toBeInTheDocument();
      // The list is in: no more asks.
      await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); });
      expect(captured.catalogFetches.length).toBe(before + 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes the chosen model and reasoning level to the request", async () => {
    await renderPane();
    fireEvent.change(screen.getByLabelText("AI provider"), { target: { value: "codex" } });
    await waitFor(() => expect(screen.getByRole("option", { name: "GPT-5.5" })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "gpt-5.5" } });
    // GPT-5.5 offers four levels; "ultra" belongs to another model and disappears.
    await waitFor(() => expect(screen.queryByRole("option", { name: "Ultra" })).not.toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Reasoning level"), { target: { value: "high" } });

    send("Review the document.");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    expect(captured.requests[0].provider).toBe("codex");
    expect(captured.requests[0].modelOptions).toEqual({ model: "gpt-5.5", reasoning: "high" });
    expect(captured.requests[0].mode).toBe("global");
    await waitFor(() => expect(screen.getByText(/Sent Whole document/)).toBeInTheDocument());
    expect(screen.getByText(/Sent Whole document/).textContent).toContain("Codex CLI · GPT-5.5 · High");

    // The preference survives a provider switch and comes back.
    fireEvent.change(screen.getByLabelText("AI provider"), { target: { value: "claude" } });
    fireEvent.change(screen.getByLabelText("AI provider"), { target: { value: "codex" } });
    expect((screen.getByLabelText("Model") as HTMLSelectElement).value).toBe("gpt-5.5");
    expect((screen.getByLabelText("Reasoning level") as HTMLSelectElement).value).toBe("high");

    // Custom model ids are typed in and sent verbatim.
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "__custom__" } });
    const custom = screen.getByLabelText("Custom model id");
    fireEvent.change(custom, { target: { value: "gpt-6-preview" } });
    fireEvent.blur(custom);
    expect((screen.getByLabelText("Model") as HTMLSelectElement).value).toBe("gpt-6-preview");

    fireEvent.click(screen.getByLabelText("Settings & diagnostics"));
    fireEvent.click(screen.getByLabelText("Rediscover models"));
    await waitFor(() => expect(captured.catalogFetches).toContain(true));
    await waitFor(() => expect(screen.getByText(/Model list refreshed/)).toBeInTheDocument());
  });

  it("leaves a comment, dismisses, restores, and clears without touching the text", async () => {
    await renderPane();
    send("Review the document.");
    await waitFor(() => expect(screen.getByText("Tighten the opening claim")).toBeInTheDocument());
    expect(captured.requests[0].mode).toBe("global");
    expect(captured.requests[0].toolAccess).toBe("full");
    expect(captured.requests[0].hostContext?.cursor).not.toBeNull();

    fireEvent.click(screen.getByTitle("Leave the suggestion as a comment on this passage"));
    await waitFor(() => expect(mock.comments.length).toBe(1));
    expect(mock.comments[0].anchorText).toBe(ORIGINAL);
    expect(mock.comments[0].text).toContain("Suggested:");
    expect(mock.text).toContain(ORIGINAL);
    await waitFor(() => expect(screen.getByText(/left as a comment/)).toBeInTheDocument());

    send("Again.");
    await waitFor(() => expect(captured.requests.length).toBe(2));
    await waitFor(() => expect(screen.getByTitle("Dismiss (recorded as rejected)")).toBeInTheDocument());
    fireEvent.click(screen.getByTitle("Dismiss (recorded as rejected)"));
    await waitFor(() => expect(screen.getByText(/dismissed/)).toBeInTheDocument());
    expect(captured.statusUpdates.map((update) => update.status)).toEqual(["accepted", "rejected"]);
    fireEvent.click(screen.getByRole("button", { name: /Restore/ }));
    await waitFor(() => expect(screen.getByTitle("Dismiss (recorded as rejected)")).toBeInTheDocument());
    expect(screen.getByText("1 pending")).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Clear the conversation"));
    await waitFor(() => expect(screen.getByText("Start a conversation")).toBeInTheDocument());
    expect(captured.statusUpdates[captured.statusUpdates.length - 1]).toMatchObject({ id: "s-2", status: "rejected", note: "Cleared from the Word pane" });
  });

  it("never applies, comments, or dismisses from a bare keypress", async () => {
    await renderPane();
    send("Tighten the first sentence.");
    await waitFor(() => expect(screen.getByText("Tighten the opening claim")).toBeInTheDocument());
    const editsBefore = mock.edits.length;
    for (const key of ["c", "a", "x", "j", "k", "Enter", "ArrowDown"]) {
      fireEvent.keyDown(window, { key });
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mock.comments).toEqual([]);
    expect(mock.edits.length).toBe(editsBefore);
    expect(screen.getByText("1 pending")).toBeInTheDocument();
    expect(captured.statusUpdates).toEqual([]);
  });

  it("sends the document's pictures with a request and applies a picture replacement in Word", async () => {
    mock.uninstall();
    mock = new MockWordHost({
      paragraphs: sampleGrantDocument(),
      documentName: "Aims.docx",
      pictures: [{ paragraphIndex: 4, base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", width: 320, height: 200, altText: "Figure 1 schematic" }]
    }).install();
    await renderPane();
    send("Figure: sharpen the schematic");
    await waitFor(() => expect(screen.getByText("Sharper schematic")).toBeInTheDocument());
    expect(captured.imageUploads).toHaveLength(1);
    expect(captured.imageUploads[0]).toMatchObject({ index: 0, width: 320, height: 200, altText: "Figure 1 schematic" });
    expect(captured.requests[0].documentImages).toHaveLength(1);
    expect(captured.requests[0].documentImages?.[0]).toMatchObject({ index: 0, url: "/api/ai/images/img-0.png" });
    const card = screen.getByLabelText("Suggestion: Sharper schematic");
    expect(card.querySelector("img[alt='Current picture']")).toHaveAttribute("src", "/api/ai/images/img-0.png");
    expect(card.querySelector("img[alt='Proposed picture']")).toHaveAttribute("src", "/api/ai/images/new-figure.png");

    // Either picture can be saved to edit it directly.
    const clicked: Array<{ href: string; download: string }> = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { clicked.push({ href: this.href, download: this.download }); });
    fireEvent.click(within(card).getByLabelText("Download proposed picture"));
    expect(clicked).toEqual([{ href: expect.stringMatching(/\/api\/ai\/images\/new-figure\.png\?download=writer-Sharper-schematic-proposed$/), download: "writer-Sharper-schematic-proposed" }]);
    click.mockRestore();
    // In Word's own panel a link cannot download: the picture opens in the default browser instead.
    const opened: string[] = [];
    const office = (globalThis as unknown as { Office?: { context?: Record<string, unknown> } }).Office;
    const context = office?.context ?? {};
    const previousUi = context.ui;
    const previousRequirements = context.requirements;
    context.ui = { openBrowserWindow: (url: string) => opened.push(url) };
    context.requirements = { isSetSupported: (name: string) => name === "OpenBrowserWindowApi" };
    fireEvent.click(within(card).getByLabelText("Download current picture"));
    context.ui = previousUi;
    context.requirements = previousRequirements;
    expect(opened).toEqual([expect.stringMatching(/\/api\/ai\/images\/img-0\.png\?download=writer-Sharper-schematic-current$/)]);

    fireEvent.click(screen.getByTitle("Replace the text as a Word tracked change"));
    await waitFor(() => expect(mock.pictureReplacements).toHaveLength(1));
    expect(mock.pictureReplacements[0]).toMatchObject({ index: 0, tracked: true });
    await waitFor(() => expect(screen.getByText(/applied in the document/)).toBeInTheDocument());

    // A second request reuses the upload instead of reading Word again.
    send("Figure: and again");
    await waitFor(() => expect(captured.requests.length).toBe(2));
    expect(captured.imageUploads).toHaveLength(1);
  });

  it("sends the document's tables with a request and applies a table change in Word", async () => {
    mock.uninstall();
    mock = new MockWordHost({
      paragraphs: sampleGrantDocument(),
      documentName: "Aims.docx",
      tables: [{ afterParagraph: 4, rows: [["Item", "Cost"], ["Personnel", "$120,000"]] }]
    }).install();
    await renderPane();
    send("Table: add travel");
    await waitFor(() => expect(screen.getByText("Add travel to the budget")).toBeInTheDocument());
    expect(captured.requests[0].documentTables).toEqual([expect.objectContaining({ index: 0, rows: [["Item", "Cost"], ["Personnel", "$120,000"]] })]);
    const card = screen.getByLabelText("Suggestion: Add travel to the budget");
    expect(card.querySelectorAll("td.changed")).toHaveLength(2);
    expect(card.textContent).toContain("3 rows × 2 columns (was 2 rows × 2 columns)");
    expect(card.querySelector("[aria-label='Leave as a comment']")).toBeNull();

    fireEvent.click(screen.getByTitle("Replace the text as a Word tracked change"));
    await waitFor(() => expect(mock.tableGrid(mock.tableIds()[0])).toEqual([["Item", "Cost"], ["Personnel", "$120,000"], ["Travel", "$5,000"]]));
    expect(mock.tableEdits.every((edit) => edit.tracked)).toBe(true);
    await waitFor(() => expect(screen.getByText(/applied in the document/)).toBeInTheDocument());
  });

  it("shows a new-figure card and inserts the figure with its caption after the anchor", async () => {
    await renderPane();
    send("NewFigure: chart it");
    await waitFor(() => expect(screen.getByText("Add an accessibility chart")).toBeInTheDocument());
    const card = screen.getByLabelText("Suggestion: Add an accessibility chart");
    expect(card.querySelector("img[alt='New figure']")?.getAttribute("src")).toBe("/api/ai/images/chart.png");
    expect(card.textContent).toContain("Figure 2. Accessibility by cell type.");
    const pictures = mock.pictures.length;
    fireEvent.click(screen.getByTitle("Replace the text as a Word tracked change"));
    await waitFor(() => expect(mock.pictures).toHaveLength(pictures + 1));
    const anchor = mock.paragraphs.findIndex((paragraph) => paragraph.text.includes(ORIGINAL));
    expect(mock.pictureEdits).toEqual([expect.objectContaining({ action: "insert", paragraphIndex: anchor + 1, tracked: true })]);
    expect(mock.paragraphs[anchor + 2]).toMatchObject({ text: "Figure 2. Accessibility by cell type.", styleBuiltIn: "Caption" });
    expect(mock.paragraphs.some((paragraph) => paragraph.text.includes(ORIGINAL))).toBe(true);
    await waitFor(() => expect(screen.getByText(/applied in the document/)).toBeInTheDocument());
  });

  it("sends a message typed while the AI works into the running turn, like the CLIs", async () => {
    await renderPane();
    send("Slow: first request");
    await waitFor(() => expect(screen.getByLabelText("Stop the request")).toBeInTheDocument());
    expect(screen.getByLabelText("Instruction for Writer")).not.toBeDisabled();
    send("also keep the citation");
    await waitFor(() => expect(captured.steers).toHaveLength(1));
    expect(captured.requests[0].runId).toMatch(/^run-/);
    expect(captured.steers[0]).toEqual({ runId: captured.requests[0].runId, text: "also keep the citation" });
    await waitFor(() => expect(screen.getByText("Sent into the running turn — the AI takes it into account in this reply")).toBeInTheDocument());
    expect(screen.queryByText(/Queued:/)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByText("Tighten the opening claim").length).toBeGreaterThan(0), { timeout: 3_000 });
    expect(captured.requests).toHaveLength(1);
  });

  it("sends the passage selected since asking along with a message typed mid-turn, and remembers it", async () => {
    await renderPane();
    send("Slow: first request");
    await waitFor(() => expect(screen.getByLabelText("Stop the request")).toBeInTheDocument());
    mock.selectText(ORIGINAL);
    send("is this accurate?");
    await waitFor(() => expect(captured.steers).toHaveLength(1));
    expect(captured.steers[0].text).toMatch(/^is this accurate\?\n\nSince asking, the user has selected a different passage/);
    expect(captured.steers[0].text).toContain(`<<<selection\n${ORIGINAL}\n>>>`);
    await waitFor(() => expect(screen.getByText(/Sent into the running turn, about the selection “Chromatin accessibility/)).toBeInTheDocument());
    await waitFor(() => expect(screen.getAllByText("Tighten the opening claim").length).toBeGreaterThan(0), { timeout: 3_000 });
    send("and the next one?");
    await waitFor(() => expect(captured.requests.length).toBe(2));
    const digest = captured.requests[1].conversation ?? [];
    expect(digest.find((turn) => turn.role === "user" && turn.content.endsWith("is this accurate?"))?.content).toMatch(/^\[On the passage "Chromatin accessibility is actually/);
  });

  it("queues the message when the running turn cannot take it, and sends it when the turn ends", async () => {
    captured.steerOk = false;
    await renderPane();
    send("Slow: first request");
    await waitFor(() => expect(screen.getByLabelText("Stop the request")).toBeInTheDocument());
    send("second request");
    await waitFor(() => expect(screen.getByText(/Queued: "second request"/)).toBeInTheDocument());
    expect(captured.requests.length).toBe(1);
    await waitFor(() => expect(captured.requests.length).toBe(2), { timeout: 3_000 });
    expect(captured.requests[1].instruction).toBe("second request");
    await waitFor(() => expect(screen.queryByText(/Queued:/)).not.toBeInTheDocument());
  });

  it("a second message for a turn that cannot take input joins the queued one; the queued note goes when the queue is discarded", async () => {
    captured.steerOk = false;
    await renderPane();
    send("Slow: first request");
    await waitFor(() => expect(screen.getByLabelText("Stop the request")).toBeInTheDocument());
    send("remove panel a");
    await waitFor(() => expect(screen.getByText(/Queued: "remove panel a"/)).toBeInTheDocument());
    send("and panel d");
    await waitFor(() => expect(screen.getByText(/Queued: "remove panel a and panel d"/)).toBeInTheDocument());
    expect(screen.getByText(/can't take new input right now/)).toBeInTheDocument();
    expect(screen.queryByText(/Sent into the running turn/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Discard the queued message"));
    expect(screen.queryByText(/Queued:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/can't take new input right now/)).not.toBeInTheDocument();
  });

  it("messages queued for a turn that cannot take input go out together as the next turn", async () => {
    captured.steerOk = false;
    await renderPane();
    send("Slow: first request");
    await waitFor(() => expect(screen.getByLabelText("Stop the request")).toBeInTheDocument());
    send("remove panel a");
    await waitFor(() => expect(screen.getByText(/Queued: "remove panel a"/)).toBeInTheDocument());
    send("and panel d");
    await waitFor(() => expect(screen.getByText(/Queued: "remove panel a and panel d"/)).toBeInTheDocument());
    await waitFor(() => expect(captured.requests.length).toBe(2), { timeout: 3_000 });
    expect(captured.requests[1].instruction).toBe("remove panel a\n\nand panel d");
    await waitFor(() => expect(screen.queryByText(/can't take new input right now/)).not.toBeInTheDocument());
  });

  it("holds a message for the next turn with Queue, and Send now delivers it into the running turn", async () => {
    await renderPane();
    send("Slow: first request");
    await waitFor(() => expect(screen.getByLabelText("Stop the request")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Instruction for Writer"), { target: { value: "after this, do the next page" } });
    fireEvent.click(screen.getByLabelText("Queue for after this turn (⇧⌘↩)"));
    await waitFor(() => expect(screen.getByText(/Queued: "after this, do the next page"/)).toBeInTheDocument());
    expect(captured.steers).toHaveLength(0);
    fireEvent.click(screen.getByText("Send now"));
    await waitFor(() => expect(captured.steers).toHaveLength(1));
    await waitFor(() => expect(screen.queryByText(/Queued:/)).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getAllByText("Tighten the opening claim").length).toBeGreaterThan(0), { timeout: 3_000 });
    expect(captured.requests).toHaveLength(1);
  });

  it("Send now on a queued message stops the turn and sends it when the turn cannot take input", async () => {
    captured.steerOk = false;
    await renderPane();
    send("Slow: first request");
    await waitFor(() => expect(screen.getByLabelText("Stop the request")).toBeInTheDocument());
    send("urgent follow-up");
    await waitFor(() => expect(screen.getByText(/Queued: "urgent follow-up"/)).toBeInTheDocument());
    fireEvent.click(screen.getByText("Send now"));
    await waitFor(() => expect(captured.requests.length).toBe(2));
    expect(captured.requests[1].instruction).toBe("urgent follow-up");
    await waitFor(() => expect(screen.getByText("Stopped.")).toBeInTheDocument());
  });

  it("In parallel on a queued message starts another agent on it now, and the running turn keeps going", async () => {
    captured.steerOk = false;
    await renderPane();
    send("Stoppable: first request");
    await waitFor(() => expect(screen.getByLabelText("Stop the request")).toBeInTheDocument());
    mock.selectText(ORIGINAL);
    send("meanwhile, check this claim");
    await waitFor(() => expect(screen.getByText(/Queued: "meanwhile, check this claim"/)).toBeInTheDocument());
    mock.setSelection(0);
    fireEvent.click(screen.getByText("In parallel"));
    await waitFor(() => expect(captured.requests.length).toBe(2));
    const second = captured.requests[1];
    expect(second.instruction).toBe("meanwhile, check this claim");
    // With the passage it was written about, in a CLI session of its own, told what the running turn does.
    expect(second.selection?.text).toBe(ORIGINAL);
    expect(second.agentSessionId).toBeUndefined();
    expect(second.parallelWork).toEqual([{ instruction: "Stoppable: first request", scope: expect.any(String) }]);
    expect(captured.stops).toEqual([]);
    expect(screen.queryByText(/Queued:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/can't take new input right now/)).not.toBeInTheDocument();
    // It answers while the first turn is still at work.
    await waitFor(() => expect(screen.getAllByText("Tighten the opening claim").length).toBeGreaterThan(0), { timeout: 3_000 });
    expect(screen.getByLabelText("Stop the request")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Stop the request"));
    await waitFor(() => expect(captured.stops).toEqual([captured.requests[0].runId]));
  });

  it("a queued message goes with the passage selected when it was written, not the one selected when it goes out", async () => {
    captured.steerOk = false;
    await renderPane();
    send("Held: first request");
    await waitFor(() => expect(runs.held).toHaveLength(1));
    mock.selectText(ORIGINAL);
    send("is this accurate?");
    await waitFor(() => expect(screen.getByText(/Queued: "is this accurate\?" · on “Chromatin accessibility is actually/)).toBeInTheDocument());
    // The author moves on before the turn ends.
    mock.setSelection(0);
    runs.held.shift()?.();
    await waitFor(() => expect(captured.requests.length).toBe(2));
    expect(captured.requests[1]).toMatchObject({ instruction: "is this accurate?", mode: "selection", selection: { text: ORIGINAL } });
    expect(captured.requests[1].documentText.slice(captured.requests[1].selection!.from, captured.requests[1].selection!.to)).toBe(ORIGINAL);
  });

  it("Queue holds the selected passage with the message", async () => {
    await renderPane();
    send("Held: first request");
    await waitFor(() => expect(runs.held).toHaveLength(1));
    mock.selectText(ORIGINAL);
    fireEvent.change(screen.getByLabelText("Instruction for Writer"), { target: { value: "shorten this" } });
    fireEvent.click(screen.getByLabelText("Queue for after this turn (⇧⌘↩)"));
    await waitFor(() => expect(screen.getByText(/Queued: "shorten this" · on “Chromatin/)).toBeInTheDocument());
    mock.setSelection(0);
    runs.held.shift()?.();
    await waitFor(() => expect(captured.requests.length).toBe(2));
    expect(captured.requests[1]).toMatchObject({ instruction: "shorten this", selection: { text: ORIGINAL } });
  });

  it("messages queued about different passages go out as one turn, each keeping its passage", async () => {
    captured.steerOk = false;
    await renderPane();
    send("Held: first request");
    await waitFor(() => expect(runs.held).toHaveLength(1));
    mock.selectText(ORIGINAL);
    send("shorten this");
    await waitFor(() => expect(screen.getByText(/Queued: "shorten this"/)).toBeInTheDocument());
    const other = "Our central hypothesis is that transient accessibility states precede lineage commitment.";
    mock.selectText(other);
    send("is this testable?");
    await waitFor(() => expect(screen.getByText(/is this testable\?" · on “Our central hypothesis/)).toBeInTheDocument());
    runs.held.shift()?.();
    await waitFor(() => expect(captured.requests.length).toBe(2));
    expect(captured.requests[1].instruction).toMatch(/^shorten this\n\(This part is about the passage the user had selected when writing it, characters [\d,]+-[\d,]+ of the document then:\)\n<<<selection\nChromatin accessibility is actually[^]*\n>>>\n\nis this testable\?$/);
    expect(captured.requests[1].selection?.text).toBe(other);
  });

  it("a message sent into a turn that never read it goes out next with the passage it was about", async () => {
    await renderPane();
    send("HeldUndelivered: first request");
    await waitFor(() => expect(runs.held).toHaveLength(1));
    mock.selectText(ORIGINAL);
    send("is this accurate?");
    await waitFor(() => expect(captured.steers).toHaveLength(1));
    mock.setSelection(0);
    runs.held.shift()?.();
    await waitFor(() => expect(captured.requests.length).toBe(2));
    expect(captured.requests[1]).toMatchObject({ instruction: "is this accurate?", selection: { text: ORIGINAL } });
  });

  it("sends a message the running turn never received as the next turn", async () => {
    await renderPane();
    send("Undelivered: first request");
    await waitFor(() => expect(captured.requests.length).toBe(2), { timeout: 3_000 });
    expect(captured.requests[1].instruction).toBe("then do the next page");
  });

  it("comments on one suggestion from its card: the reply revises it and the earlier card is withdrawn", async () => {
    await renderPane();
    send("Tighten the first sentence.");
    await waitFor(() => expect(screen.getByText("Tighten the opening claim")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    const noteBox = screen.getByLabelText("Your note about this change");
    fireEvent.change(noteBox, { target: { value: "Keep the citation." } });
    fireEvent.click(screen.getByLabelText("Send this note about the change"));
    await waitFor(() => expect(captured.requests.length).toBe(2));
    expect(captured.requests[1].instruction).toBe("Keep the citation.");
    expect(captured.requests[1].focus).toMatchObject({ suggestionId: "s-1", title: "Tighten the opening claim", original: ORIGINAL, replacement: REPLACEMENT });

    await waitFor(() => expect(screen.getByText("Tighten the opening claim, keeping the citation")).toBeInTheDocument());
    expect(screen.getByText(/Revision of Tighten the opening claim/)).toBeInTheDocument();
    const earlier = screen.getByLabelText("Handled suggestion: Tighten the opening claim");
    expect(earlier.textContent).toContain("revised");
    expect(screen.getByText("1 pending")).toBeInTheDocument();
    // The note box closes after sending, and no decision was posted for the withdrawal (the sidecar recorded it).
    expect(screen.queryByLabelText("Your note about this change")).not.toBeInTheDocument();
    expect(captured.statusUpdates).toEqual([]);

    // The digest tells the AI what happened to the earlier suggestion.
    send("Now the next sentence.");
    await waitFor(() => expect(captured.requests.length).toBe(3));
    const digest = captured.requests[2].conversation ?? [];
    expect(digest.some((turn) => turn.role === "user" && turn.content.startsWith('[About "Tighten the opening claim"] Keep the citation.'))).toBe(true);
    expect(digest.some((turn) => turn.role === "assistant" && turn.decisions?.some((decision) => decision.status === "superseded"))).toBe(true);
  });

  it("starts a new conversation without dismissing pending suggestions", async () => {
    await renderPane();
    send("Tighten the first sentence.");
    await waitFor(() => expect(screen.getByText("Tighten the opening claim")).toBeInTheDocument());
    send("And again.");
    await waitFor(() => expect(captured.requests.length).toBe(2));
    expect(captured.requests[1].agentSessionId).toBe("sess-claude-1");
    const decisionsBefore = captured.statusUpdates.length;

    fireEvent.click(screen.getByLabelText("Start a new conversation"));
    await waitFor(() => expect(screen.getByText(/New conversation — earlier turns are no longer sent/)).toBeInTheDocument());
    expect(screen.getByText(/Carried over \d+ pending suggestions? from the previous conversation/)).toBeInTheDocument();
    expect(screen.getAllByText("Tighten the opening claim").length).toBeGreaterThan(0);
    expect(screen.getByText(/^\d+ pending$/)).toBeInTheDocument();
    expect(captured.statusUpdates.length).toBe(decisionsBefore);

    send("Fresh start.");
    await waitFor(() => expect(captured.requests.length).toBe(3));
    expect(captured.requests[2].agentSessionId).toBeUndefined();
    expect(captured.requests[2].conversation).toBeUndefined();
  });

  it("carries the conversation and resumes the provider session on follow-ups", async () => {
    await renderPane();
    send("Tighten the first sentence.");
    await waitFor(() => expect(screen.getByText("Tighten the opening claim")).toBeInTheDocument());
    expect(captured.requests[0].agentSessionId).toBeUndefined();
    expect(captured.requests[0].conversation).toBeUndefined();
    fireEvent.click(screen.getByTitle("Dismiss (recorded as rejected)"));
    await waitFor(() => expect(screen.getByText(/dismissed/)).toBeInTheDocument());

    send("Try again, but keep the citation.");
    await waitFor(() => expect(captured.requests.length).toBe(2));
    const followUp = captured.requests[1];
    expect(followUp.agentSessionId).toBe("sess-claude-1");
    expect(followUp.conversation?.map((turn) => turn.role)).toEqual(["user", "assistant"]);
    expect(followUp.conversation?.[0].content).toBe("Tighten the first sentence.");
    expect(followUp.conversation?.[1].decisions).toEqual([{ ref: null, title: "Tighten the opening claim", status: "dismissed", note: null }]);
    await waitFor(() => expect(screen.getAllByText(/Sent Whole document/).length).toBe(2));
    fireEvent.click(screen.getAllByText(/Sent Whole document/)[1]);
    expect(screen.getByText(/2 earlier turns with your decisions · provider session resumed/)).toBeInTheDocument();

    // Switching provider starts that provider's own session; clearing forgets all of them.
    fireEvent.change(screen.getByLabelText("AI provider"), { target: { value: "codex" } });
    send("And for Codex.");
    await waitFor(() => expect(captured.requests.length).toBe(3));
    expect(captured.requests[2].agentSessionId).toBeUndefined();
    expect(captured.requests[2].conversation?.length).toBe(4);
    fireEvent.click(screen.getByLabelText("Clear the conversation"));
    await waitFor(() => expect(screen.getByText("Start a conversation")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("AI provider"), { target: { value: "claude" } });
    send("Fresh start.");
    await waitFor(() => expect(captured.requests.length).toBe(4));
    expect(captured.requests[3].agentSessionId).toBeUndefined();
    expect(captured.requests[3].conversation).toBeUndefined();
  });

  it("attaches files dropped anywhere on the pane", async () => {
    await renderPane();
    const shell = document.querySelector(".wp-shell")!;
    const file = new File(["notes"], "dropped-notes.pdf", { type: "application/pdf" });
    const dataTransfer = { types: ["Files"], files: [file], dropEffect: "none" };
    fireEvent.dragEnter(shell, { dataTransfer });
    expect(screen.getByText("Drop to attach as reference files")).toBeInTheDocument();
    fireEvent.dragOver(shell, { dataTransfer });
    fireEvent.drop(shell, { dataTransfer });
    await waitFor(() => expect(screen.getByText("dropped-notes.pdf")).toBeInTheDocument());
    expect(screen.queryByText("Drop to attach as reference files")).toBeNull();
    // Text dragged from the document is not a file drop.
    fireEvent.dragEnter(shell, { dataTransfer: { types: ["text/plain"], files: [] } });
    expect(screen.queryByText("Drop to attach as reference files")).toBeNull();
  });

  it("attaches a picture pasted into the message box; a text paste stays text", async () => {
    await renderPane();
    const box = screen.getByLabelText("Instruction for Writer");
    const picture = new File(["png"], "image.png", { type: "image/png" });
    fireEvent.paste(box, { clipboardData: { getData: () => "", items: [{ kind: "file", type: "image/png", getAsFile: () => picture }], files: [picture] } });
    await waitFor(() => expect(screen.getByText(/^pasted-image-\d{8}-\d{6}\.png$/)).toBeInTheDocument());
    const text = new File(["png"], "image.png", { type: "image/png" });
    const pasted = fireEvent.paste(box, { clipboardData: { getData: (type: string) => (type === "text/plain" ? "copied from Word" : ""), items: [{ kind: "file", type: "image/png", getAsFile: () => text }], files: [text] } });
    // Not prevented: the browser pastes the text as usual.
    expect(pasted).toBe(true);
    expect(screen.getAllByText(/^pasted-image-/)).toHaveLength(1);
    send("What does this screenshot show?");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    expect(captured.requests[0].attachments?.map((attachment) => attachment.name)).toEqual([expect.stringMatching(/^pasted-image-\d{8}-\d{6}\.png$/)]);
  });

  it("shows a dropped file at once and a send made while it uploads still includes it", async () => {
    await renderPane();
    const input = screen.getByLabelText("Attach reference files", { selector: "input" });
    fireEvent.change(input, { target: { files: [new File(["big"], "slow-paper.pdf", { type: "application/pdf" })] } });
    // The chip is there before the sidecar has answered.
    expect(screen.getByText("slow-paper.pdf")).toBeInTheDocument();
    expect(screen.getByText("reading…")).toBeInTheDocument();

    send("Use the paper.");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(captured.requests.length).toBe(0);
    captured.releaseUpload?.();
    await waitFor(() => expect(captured.requests.length).toBe(1));
    expect(captured.requests[0].attachments?.map((attachment) => attachment.name)).toEqual(["slow-paper.pdf"]);
    expect(screen.queryByText("reading…")).toBeNull();
  });

  it("attaches reference files and sends them with every request", async () => {
    await renderPane();
    const input = screen.getByLabelText("Attach reference files", { selector: "input" });
    fireEvent.change(input, { target: { files: [new File(["hello"], "reviewer-notes.pdf", { type: "application/pdf" })] } });
    await waitFor(() => expect(screen.getByText("reviewer-notes.pdf")).toBeInTheDocument());
    expect(screen.getByText(/Attached reviewer-notes.pdf/)).toBeInTheDocument();

    send("Use the reviewer notes.");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    expect(captured.requests[0].attachments?.map((attachment) => attachment.name)).toEqual(["reviewer-notes.pdf"]);
    const sent = screen.getByText(/Sent Whole document/);
    expect(sent.textContent).toContain("+ 1 file");
    fireEvent.click(sent);
    expect(screen.getByText(/reviewer-notes.pdf \(\d+ chars\)/)).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Remove reviewer-notes.pdf"));
    await waitFor(() => expect(screen.queryByText("reviewer-notes.pdf")).not.toBeInTheDocument());
    send("Again without the file.");
    await waitFor(() => expect(captured.requests.length).toBe(2));
    expect(captured.requests[1].attachments).toBeUndefined();
  });

  it("lays the reply out in the agent's sections and applies a whole section", async () => {
    await renderPane();
    send("Sections: review the aims.");
    await waitFor(() => expect(screen.getByText("Sharpen the innovation claim")).toBeInTheDocument());
    expect(screen.getByRole("heading", { name: "Significance" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Approach" })).toBeInTheDocument();
    expect(screen.getByText("Two claims were softer than the data supports.")).toBeInTheDocument();
    expect(screen.queryByText(/\[S1\]/)).not.toBeInTheDocument();
    // Cards sit under their sections; the advisory card in "Approach" has no apply, so no Apply-all there.
    const significance = screen.getByLabelText("Significance");
    expect(significance.textContent).toContain("Tighten the opening claim");
    expect(significance.textContent).toContain("Sharpen the innovation claim");
    expect(screen.getByLabelText("Approach").textContent).toContain("Note on pitfalls");
    expect(screen.queryByLabelText(/Apply all \d+ in Approach/)).not.toBeInTheDocument();
    expect(screen.getByText("3 pending")).toBeInTheDocument();

    expect(screen.getByLabelText("Apply all 2 in this reply")).toBeInTheDocument();
    const runsBefore = mock.runCount;
    fireEvent.click(screen.getByLabelText("Apply all 2 in Significance"));
    await waitFor(() => {
      expect(mock.text).toContain(REPLACEMENT);
      expect(mock.text).toContain("regulatory variation shapes disease risk. Its mechanisms remain poorly understood");
    }, { timeout: 8_000 });
    expect(mock.trackedChanges.length).toBeGreaterThanOrEqual(2);
    await waitFor(() => expect(screen.getByText(/Applied 2 suggestions as tracked changes/)).toBeInTheDocument());
    expect(screen.getByText("1 pending")).toBeInTheDocument();
    expect(captured.statusUpdates.filter((update) => update.status === "accepted").length).toBe(2);
    // One batch: a read before, the batch itself, a read after (plus a focus read), not a full cycle per suggestion.
    expect(mock.runCount - runsBefore).toBeLessThanOrEqual(6);
  });

  it("autoheals an edit whose passage changed: merges it with later edits, or offers to redo it when they collide", async () => {
    await renderPane();
    send("Review the document.");
    await screen.findByTitle(/Replace the text/);
    // The author edits the same sentence elsewhere, in words the suggestion does not touch.
    act(() => {
      const at = mock.text.indexOf("of gene regulation");
      mock.replaceRange(at, at + "of gene regulation".length, "of gene expression regulation");
    });
    fireEvent.click(screen.getByTitle(/Replace the text/));
    await waitFor(() => expect(mock.text).toContain("Chromatin accessibility is a key determinant of gene expression regulation, and many studies have examined it."), { timeout: 8_000 });
    await waitFor(() => expect(screen.getByText(/merged with the edits made to this passage/)).toBeInTheDocument());

    // A second suggestion whose words the author already rewrote differently: not applied, and redo is offered.
    send("Review it again.");
    await waitFor(() => expect(captured.requests.length).toBe(2));
    const card = await screen.findByLabelText("Suggestion: Tighten the opening claim");
    act(() => {
      const at = mock.text.indexOf("a key determinant");
      mock.replaceRange(at, at + "a key determinant".length, "a decisive factor");
    });
    fireEvent.click(within(card).getByTitle(/Replace the text/));
    const redo = await within(card).findByRole("button", { name: /Update to current text/ }, { timeout: 8_000 });
    fireEvent.click(redo);
    await waitFor(() => expect(captured.requests.length).toBe(3));
    expect(captured.requests[2].instruction).toContain("redo this suggestion on the current text");
    expect(captured.requests[2].focus?.title).toBe("Tighten the opening claim");
  }, 30_000);

  it("stays off Word's thread while the author types, and re-reads once after the pause", async () => {
    await renderPane();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const runsBefore = mock.runCount;
    // Realistic typing: keystrokes 80 ms apart, a short pause between words,
    // and one longer pause to think — never the 1.5 s that counts as stopping.
    const gaps = [80, 80, 80, 80, 350, 80, 80, 80, 350, 80, 80, 1_000, 80, 80, 350, 80, 80];
    for (const gap of gaps) {
      act(() => {
        const at = mock.text.indexOf("Innovation");
        mock.replaceRange(at, at, "x");
        mock.setSelection(at + 1);
      });
      await new Promise((resolve) => setTimeout(resolve, gap));
    }
    const duringTyping = mock.runCount - runsBefore;
    expect(duringTyping).toBe(0);
    // After the pause: one snapshot (plus its caret read), not one per keystroke.
    await waitFor(() => expect(screen.getByText(`${mock.text.trim().split(/\s+/).length} words`)).toBeInTheDocument(), { timeout: 4_000 });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(mock.runCount - runsBefore).toBeLessThanOrEqual(4);
  });

  it("sends the document's comments with a request", async () => {
    mock.uninstall();
    mock = new MockWordHost({
      paragraphs: sampleGrantDocument(),
      documentName: "Aims.docx",
      viewport: { pageChars: 700, visibleChars: 600 },
      comments: [{ anchorText: "Chromatin accessibility", text: "Cite the 2019 atlas here.", author: "Reviewer 2", replies: [{ author: "Jian", text: "Will do." }] }]
    }).install();
    await renderPane();
    send("Address the reviewer comments.");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    expect(captured.requests[0].documentComments).toEqual([expect.objectContaining({
      author: "Reviewer 2",
      text: "Cite the 2019 atlas here.",
      anchorText: "Chromatin accessibility",
      resolved: false,
      replies: [expect.objectContaining({ author: "Jian", text: "Will do." })]
    })]);
  });

  it("re-reads the document when Word changes outside the pane", async () => {
    await renderPane();
    expect(screen.getByText(/^\d+ words$/).textContent).toBe(`${mock.text.trim().split(/\s+/).length} words`);
    act(() => {
      const index = mock.text.indexOf("Innovation");
      mock.replaceRange(index, index + "Innovation".length, "Innovation and impact and reach");
    });
    await waitFor(() => expect(screen.getByText(`${mock.text.trim().split(/\s+/).length} words`)).toBeInTheDocument(), { timeout: 7_000 });
  });

  it("does not re-read the whole document during pauses to think, only at a break", async () => {
    await renderPane();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const readsBefore = mock.bodyReads;
    // Writing with 2-3 s pauses between phrases: each pause is long enough for
    // a caret read, never for a whole-document read.
    for (const pause of [2_000, 3_000, 2_500]) {
      for (let key = 0; key < 4; key += 1) {
        act(() => {
          const at = mock.text.indexOf("Innovation");
          mock.replaceRange(at, at, "x");
          mock.setSelection(at + 1);
        });
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
    expect(mock.bodyReads - readsBefore).toBe(0);
    // The break: one whole-document read.
    await waitFor(() => expect(mock.bodyReads - readsBefore).toBe(1), { timeout: 6_000 });
    expect(screen.getByText(`${mock.text.trim().split(/\s+/).length} words`)).toBeInTheDocument();
  }, 20_000);

  it("catches up at once when the author turns to the pane", async () => {
    await renderPane();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const readsBefore = mock.bodyReads;
    act(() => {
      const at = mock.text.indexOf("Innovation");
      mock.replaceRange(at, at, "New words here ");
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(mock.bodyReads - readsBefore).toBe(0);
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.getByText(`${mock.text.trim().split(/\s+/).length} words`)).toBeInTheDocument(), { timeout: 1_000 });
  });

  it("restores the conversation when the document is opened again, and follow-ups resume it", async () => {
    const first = await renderPane();
    send("Tighten the first sentence.");
    await waitFor(() => expect(screen.getByText("Tighten the opening claim")).toBeInTheDocument());
    await waitFor(() => {
      const saved = conversations.store!.read("word:file:///Users/mock/Documents/Aims.docx");
      expect(saved.turns.map((entry) => (entry.turn as { status?: string }).status)).toEqual([undefined, "done"]);
      expect(saved.suggestions).toHaveLength(1);
    });
    first.unmount();

    // Reopened: the transcript, the pending card and the provider session come back.
    const { App } = await import("../src/word/App");
    render(<App />);
    await waitFor(() => expect(screen.getByText(/Conversation restored — 2 turns/)).toBeInTheDocument());
    expect(screen.getByText("Tighten the first sentence.")).toBeInTheDocument();
    expect(screen.getByText("Tighten the opening claim")).toBeInTheDocument();
    expect(screen.getByText("1 pending")).toBeInTheDocument();
    send("Now keep the citation.");
    await waitFor(() => expect(captured.requests.length).toBe(2));
    expect(captured.requests[1].agentSessionId).toBe("sess-claude-1");
    expect(captured.requests[1].conversation?.[0].content).toBe("Tighten the first sentence.");
  });

  it("renders a window of a long conversation and loads earlier turns on demand", async () => {
    const key = "word:file:///Users/mock/Documents/Aims.docx";
    for (let index = 1; index <= 150; index += 1) {
      const at = new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString();
      conversations.store!.write(key, { turns: [{ id: `old-${index}`, turn: { id: `old-${index}`, role: "user", at, text: `Earlier request number ${index}` } }] });
    }
    await renderPane();
    await waitFor(() => expect(screen.getByText("Earlier request number 150")).toBeInTheDocument());
    // 40 restored; only the latest window is in the DOM.
    expect(screen.queryByText("Earlier request number 110")).toBeNull();
    expect(screen.getByText("Earlier request number 112")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Show earlier turns"));
    await waitFor(() => expect(screen.getByText("Earlier request number 80")).toBeInTheDocument());
    expect(screen.queryByText("Earlier request number 70")).toBeNull();
    // A new conversation stops restoring the old turns.
    fireEvent.click(screen.getByLabelText("Start a new conversation"));
    await waitFor(() => expect(conversations.store!.read(key).turns.map((entry) => entry.id).some((id) => id.startsWith("old-"))).toBe(false));
  });
});

describe("A document Writer cannot read", () => {
  const REASON = "Google won't let Writer open this doc: it is open as another account.";
  let refused = true;

  beforeEach(async () => {
    refused = true;
    const { setDocumentHost, wordDocumentHost } = await import("../src/word/hostBridge");
    setDocumentHost({
      ...wordDocumentHost,
      readDocumentSnapshot: async (capabilities, options) => {
        if (refused) throw new Error(REASON);
        return { ...(await wordDocumentHost.readDocumentSnapshot(capabilities, options)), documentKey: "gdocs:paper" };
      },
      readDocumentIdentity: async () => ({ documentKey: "gdocs:paper", documentName: "Aims.docx" })
    });
  });

  afterEach(async () => {
    const { setDocumentHost, wordDocumentHost } = await import("../src/word/hostBridge");
    setDocumentHost(wordDocumentHost);
  });

  async function renderRefused() {
    const { App } = await import("../src/word/App");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("alert", { name: "Writer can't read this document" })).toBeInTheDocument());
    await waitFor(() => expect(captured.catalogFetches.length).toBeGreaterThan(0));
  }

  it("says why and keeps saying it, instead of waiting for the document", async () => {
    await renderRefused();
    expect(within(screen.getByRole("alert", { name: "Writer can't read this document" })).getByText(REASON)).toBeInTheDocument();
    expect(screen.queryByText(/Waiting for the document/)).toBeNull();
  });

  it("keeps a message sent meanwhile in the chat, saved, and ready to send again", async () => {
    conversations.store!.write("gdocs:paper", { turns: [{ id: "earlier", turn: { id: "earlier", role: "user", at: new Date().toISOString(), text: "An earlier question." } }] });
    await renderRefused();
    await waitFor(() => expect(screen.getByText("An earlier question.")).toBeInTheDocument());

    send("Please keep this message.");
    await waitFor(() => expect(screen.getByText(/Not sent — Writer couldn't read the document\./)).toBeInTheDocument());
    expect(screen.getByText("Please keep this message.", { selector: ":not(textarea)" })).toBeInTheDocument();
    expect(captured.requests).toEqual([]);
    expect(screen.getByLabelText("Instruction for Writer")).toHaveValue("Please keep this message.");
    await waitFor(() => expect(conversations.store!.read("gdocs:paper", {}).turns.map((entry) => (entry.turn as { text: string }).text)).toContain("Please keep this message."));
    expect(conversations.store!.read("gdocs:paper", {}).turns.map((entry) => (entry.turn as { text: string }).text)).toContain("An earlier question.");
  });

  it("recovers on Check again, and does not repeat the new message in the conversation it sends", async () => {
    await renderRefused();
    refused = false;
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(screen.queryByRole("alert", { name: "Writer can't read this document" })).toBeNull());
    await waitFor(() => expect(screen.getByText("Aims.docx")).toBeInTheDocument());
    send("Now it can be read.");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    expect(captured.requests[0].instruction).toBe("Now it can be read.");
    expect(captured.requests[0].conversation).toBeUndefined();
  });
});

describe("The same document open in another window", () => {
  const key = "word:file:///Users/mock/Documents/Aims.docx";
  const at = () => new Date().toISOString();
  const otherWindowRun = (runId: string) => conversations.store!.write(key, { turns: [
    { id: "w2-u", turn: { id: "w2-u", role: "user", at: at(), text: "Review the aims (other window)." } },
    { id: "w2-a", turn: { id: "w2-a", role: "assistant", at: at(), text: "", status: "running", engine: "Claude", suggestionIds: [], progress: "Reading the document…", origin: "pane", activity: [], runId, provider: "claude" } }
  ] });

  it("shows what the other window asks and gets, its decisions, and the next message continues its session", async () => {
    await renderPane();
    conversations.store!.write(key, {
      turns: [
        { id: "w2-u", turn: { id: "w2-u", role: "user", at: at(), text: "Asked in the other window." } },
        { id: "w2-a", turn: { id: "w2-a", role: "assistant", at: at(), text: "Answered in the other window.", status: "done", engine: "Claude", suggestionIds: ["w2-s1"], progress: null, origin: "pane", activity: [], provider: "claude" } }
      ],
      suggestions: [{ id: "w2-s1", turnId: "w2-a", suggestion: { id: "w2-s1", title: "Shorten the aims", original: ORIGINAL, replacement: REPLACEMENT, rationale: "Shorter.", confidence: 0.8, target: "global", range: null, status: "pending" } }],
      cards: { "w2-s1": { state: { outcome: null }, pending: true } },
      sessions: { claude: "sess-other-window" }
    });
    await waitFor(() => expect(screen.getByText("Answered in the other window.")).toBeInTheDocument());
    expect(screen.getByText("Asked in the other window.")).toBeInTheDocument();
    expect(screen.getAllByText("Shorten the aims").length).toBeGreaterThan(0);
    // Applied there: decided here too.
    conversations.store!.write(key, { cards: { "w2-s1": { state: { outcome: "applied", detail: null }, pending: false } } });
    await waitFor(() => expect(screen.getByLabelText("Handled suggestion: Shorten the aims")).toBeInTheDocument());
    send("And now from this window.");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    expect(captured.requests[0].agentSessionId).toBe("sess-other-window");
    expect(captured.requests[0].conversation?.map((turn) => turn.role)).toEqual(["user", "assistant"]);
    expect(captured.requests[0].conversation?.[0].content).toBe("Asked in the other window.");
    // What this window says goes into the record the other window reads.
    await waitFor(() => expect(conversations.store!.read(key).turns.map((entry) => (entry.turn as { text?: string }).text)).toContain("And now from this window."));
  });

  it("follows a reply the other window is running: its progress, a message into it, and its result", async () => {
    let finish: (value: unknown) => void = () => undefined;
    runs.results.set("run-w2", new Promise((resolve) => { finish = resolve; }));
    await renderPane();
    otherWindowRun("run-w2");
    await waitFor(() => expect(screen.getByLabelText("Stop the request")).toBeInTheDocument());
    const now = at();
    const stage = { provider: "claude", stage: "Reading the Specific Aims", runId: "run-w2", passIndex: null, passTotal: null, startedAt: now, updatedAt: now, timeoutMs: null };
    act(() => sessionFetch.onProgress?.(stage, [stage]));
    await waitFor(() => expect(screen.getAllByText(/Reading the Specific Aims/).length).toBeGreaterThan(0));
    send("Keep the second aim as it is.");
    await waitFor(() => expect(captured.steers).toEqual([{ runId: "run-w2", text: expect.stringContaining("Keep the second aim as it is.") }]));
    expect(captured.requests).toHaveLength(0);
    // The window that started the run sends on what it could not deliver; this one does not send it a second time.
    finish({ ai: { message: "Reviewed for the other window.", provider: "claude", suggestions: [], agentSessionId: "sess-w2", activity: [], undeliveredSteers: ["Keep the second aim as it is."] }, session: { id: "word-session" }, sessionReused: false });
    await waitFor(() => expect(screen.getByText("Reviewed for the other window.")).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByLabelText("Stop the request")).not.toBeInTheDocument());
    expect(captured.requests).toHaveLength(0);
    expect(screen.queryByText(/Queued:/)).not.toBeInTheDocument();
    send("Next question.");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    expect(captured.requests[0].agentSessionId).toBe("sess-w2");
  });

  it("Stop here stops the reply the other window is running", async () => {
    runs.results.set("run-w2", new Promise(() => undefined));
    await renderPane();
    otherWindowRun("run-w2");
    await waitFor(() => expect(screen.getByLabelText("Stop the request")).toBeInTheDocument());
    fireEvent.click(screen.getByLabelText("Stop the request"));
    await waitFor(() => expect(captured.stops).toEqual(["run-w2"]));
  });

  it("starts over when the other window starts a new conversation", async () => {
    conversations.store!.write(key, { turns: [{ id: "old-u", turn: { id: "old-u", role: "user", at: at(), text: "From before." } }], sessions: { claude: "sess-old" } });
    await renderPane();
    await waitFor(() => expect(screen.getByText("From before.")).toBeInTheDocument());
    conversations.store!.reset(key, "new");
    await waitFor(() => expect(screen.getByText(/A new conversation was started in another window/)).toBeInTheDocument());
    expect(screen.queryByText("From before.")).not.toBeInTheDocument();
    send("A fresh question.");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    expect(captured.requests[0].agentSessionId).toBeUndefined();
    expect(captured.requests[0].conversation).toBeUndefined();
  });

  it("catches up on what it missed while its connection was down", async () => {
    await renderPane();
    const listening = sessionFetch.onConversationUpdated;
    sessionFetch.onConversationUpdated = null;
    conversations.store!.write(key, { turns: [{ id: "w2-off", turn: { id: "w2-off", role: "user", at: at(), text: "Said while this window was offline." } }] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    sessionFetch.onConversationUpdated = listening;
    expect(screen.queryByText("Said while this window was offline.")).not.toBeInTheDocument();
    act(() => sessionFetch.onConnection?.(true));
    await waitFor(() => expect(screen.getByText("Said while this window was offline.")).toBeInTheDocument());
  });

  it("does not echo its own messages back as copies", async () => {
    await renderPane();
    send("Tighten the first sentence.");
    await waitFor(() => expect(screen.getByText("Tighten the opening claim")).toBeInTheDocument());
    await waitFor(() => expect(conversations.store!.read(key).turns).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(screen.getAllByText("Tighten the first sentence.")).toHaveLength(1);
    expect(screen.getAllByText("Tighten the opening claim")).toHaveLength(1);
  });
});

describe("A reply still running when the pane was refreshed", () => {
  const key = "word:file:///Users/mock/Documents/Aims.docx";
  const seed = (runId: string) => conversations.store!.write(key, { turns: [
    { id: "u-away", turn: { id: "u-away", role: "user", at: "2026-11-12T10:00:00.000Z", text: "Work on this while I refresh." } },
    { id: "a-away", turn: { id: "a-away", role: "assistant", at: "2026-11-12T10:00:00.000Z", text: "", status: "running", engine: "Claude", suggestionIds: [], progress: null, origin: "pane", activity: [], runId, provider: "claude" } }
  ] });

  it("picks the run up again and shows its reply when it finishes", async () => {
    seed("run-away");
    runs.results.set("run-away", { ai: { message: "Done while you were away.", provider: "claude", suggestions: [], agentSessionId: null, activity: [] }, session: { id: "word-session" }, sessionReused: false });
    await renderPane();
    await waitFor(() => expect(screen.getByText("Done while you were away.")).toBeInTheDocument());
    expect(screen.getByText("Work on this while I refresh.")).toBeInTheDocument();
    await waitFor(() => expect((conversations.store!.read(key, {}).turns.find((entry) => entry.id === "a-away")!.turn as { status: string }).status).toBe("done"));
  });

  it("says the reply was lost when the sidecar no longer has the run", async () => {
    seed("run-gone");
    await renderPane();
    await waitFor(() => expect(screen.getByText(/Interrupted — Writer's sidecar restarted while this ran/)).toBeInTheDocument());
  });

  it("stops the run on the sidecar when Stop is pressed, not just the wait here", async () => {
    await renderPane();
    send("Slow: take your time.");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    fireEvent.click(screen.getByLabelText(/^Stop/));
    await waitFor(() => expect(captured.stops).toEqual([captured.requests[0].runId]));
    await waitFor(() => expect(screen.getByText("Stopped.")).toBeInTheDocument());
  });

  it("keeps the suggestions a stopped run had already proposed", async () => {
    await renderPane();
    send("Stoppable: review everything.");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    fireEvent.click(screen.getByLabelText(/^Stop/));
    await waitFor(() => expect(screen.getByText(/proposed before you stopped is kept/)).toBeInTheDocument());
    expect(screen.getAllByText("Kept after Stop").length).toBeGreaterThan(0);
    expect(screen.queryByText("Stopped.")).toBeNull();
  });
});

describe("The pane in Google Docs", () => {
  beforeEach(async () => {
    const { setDocumentHost, wordDocumentHost } = await import("../src/word/hostBridge");
    setDocumentHost({
      ...wordDocumentHost,
      waitForHost: async (timeoutMs) => {
        const boot = await wordDocumentHost.waitForHost(timeoutMs);
        return { ...boot, detail: "Connected to Google Docs.", capabilities: { ...boot.capabilities, hostName: "Google Docs", trackChanges: false } };
      },
      detectCapabilities: (host) => ({ ...wordDocumentHost.detectCapabilities(host), hostName: "Google Docs", trackChanges: false })
    });
  });

  afterEach(async () => {
    const { setDocumentHost, wordDocumentHost } = await import("../src/word/hostBridge");
    setDocumentHost(wordDocumentHost);
  });

  it("says Google Docs, not Word, in what it tells the author and records", async () => {
    const { App } = await import("../src/word/App");
    render(<App />);
    await waitFor(() => expect(screen.getByText("Aims.docx")).toBeInTheDocument());
    await waitFor(() => expect(captured.catalogFetches.length).toBeGreaterThan(0));
    expect(screen.getByLabelText("Re-read the document from Google Docs")).toBeInTheDocument();
    act(() => {
      mock.selectText(ORIGINAL);
    });
    await waitFor(() => expect(screen.getByText(/Selection · 23 words/)).toBeInTheDocument());
    send("Tighten this.");
    await waitFor(() => expect(captured.requests.length).toBe(1));
    await waitFor(() => expect(captured.chat[0]?.content).toContain("[Google Docs pane sent Selection"));
    fireEvent.click(await screen.findByTitle("Replace the text in Google Docs"));
    // The stand-in host underneath is Word's, which applies as a tracked change.
    await waitFor(() => expect(screen.getByText(/^Applied .*Google Docs\.$/)).toBeInTheDocument());
    expect(screen.queryByText(/in Word/)).toBeNull();
  });
});

