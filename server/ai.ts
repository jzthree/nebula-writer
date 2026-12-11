import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { type AiConversationTurn, type AiModelOptions, AI_CONTEXT_CHAR_LIMIT, type AiProviderName, type AiRequest, type AiResponse, type AiSuggestion, type ProviderSmokeResponse, DEFAULT_AI_TOOL_ACCESS, isAiToolAccess, type AiToolAccess } from "../src/shared";

import { describeDocumentComments, suggestionAnchorFor } from "../src/shared";
import { matchCommentsToSelection } from "../src/commentMatching";
import { EMPHASIS_NOTATION_NOTE, hasSuggestedEdits, renderEmphasis, SUGGESTED_EDIT_NOTATION_NOTE } from "../src/emphasis";
import { parseQuotedReplacement, parseQuotedText, sameEmphasisSpans, stagedEmphasis } from "./emphasis-staging";
import { cliEnablementDiagnostic, cliTimeoutMs, formatCliTimeout, isCliExecutionEnabled, resolveCliCommand, type CliProviderName } from "./cli-runtime";
import { elideLongPayloads, STDERR_TAIL_CHARS } from "./cli-output";
export { elideLongPayloads } from "./cli-output";
import { CodexAppServerUnavailable, runCodexAppServer } from "./codex-app-server";
import { LOCAL_AI_PROVIDERS, LOCAL_AI_PROVIDER_INFO, providerCliName } from "../src/providers";
import { createAgentRun, deleteAgentRun, recordAgentActivity, type AgentRunContext } from "./agent-run";
import { describeWordHostContext } from "./word-context";
import { ensureWriterCliHome, ensureWriterCodexMirrorHome, resolveWriterCliHome } from "./cli-home";
import { codexServiceTier, codexServiceTierArg, modelCliArgs } from "./model-catalog";
import { writingStyleLines } from "./writing-style";
import { cliSentenceVetter, describeObjections, unresolvedNote, vetEdits, vettingEnabled, type SentenceVetter, type VettingCliRunner } from "./sentence-vetting";
import { ClaudeStreamParser, CodexStreamParser, runAgentTurn, type AgentEvent } from "./agent-runtime";
import { onAntigravityAccounts, type AntigravityAccount } from "./antigravity-accounts";
import { claudeAccountEnv, isClaudeLimitText, isClaudeSignedOutText, onClaudeAccounts, type ClaudeAccount, type ClaudeWaiting } from "./claude-accounts";
import { broadcastAiProgress } from "./realtime";
import { containsAnchoredText, documentImageLabel, isImageCandidate, isTableCandidate, normalizeConfidence, normalizeWhitespace, replacementRequiresAuthorConfirmation, validateImageCandidate, validateTableCandidate } from "./suggestion-validation";
import { documentTableLabel, gridForPrompt } from "../src/tables";
import { imageMimeForName } from "./image-files";
import { describeFocus, linkRevision } from "./revisions";
import { nearestDocumentExcerpt, repairAnchor } from "./anchor-repair";
import { conversationStore } from "./conversation-store";
import { describeDocumentDelta } from "./document-delta";

const SMOKE_TEST_TEXT = "This is actually very wordy [@smith2020] while $E=mc^2$ stays.";
const CLI_TIMEOUT_KILL_GRACE_MS = 500;
// Streaming CLI output (JSONL events plus partial deltas) is several times the
// size of the final reply, so the memory guard is generous.
const MAX_CLI_DIAGNOSTIC_CHARS = 4_000;
const CLI_ENV_OVERRIDES: NodeJS.ProcessEnv = {
  CLICOLOR: "0",
  FORCE_COLOR: "0",
  GIT_PAGER: "cat",
  NO_COLOR: "1",
  PAGER: "cat",
  TERM: "dumb",
  // writer_stage_suggestions vets every changed sentence before it answers,
  // which can take minutes for a large batch: give MCP tool calls an hour.
  MCP_TOOL_TIMEOUT: process.env.MCP_TOOL_TIMEOUT ?? "3600000"
};

export interface DocumentCoverageChunk {
  index: number;
  total: number;
  start: number;
  end: number;
  totalLength: number;
  text: string;
}

interface CliPromptOptions {
  coveragePass?: DocumentCoverageChunk;
  /** Stands in for the full document in a resumed thread that already holds it (document-delta.ts). */
  documentDelta?: string[] | null;
  /** What a resumed thread was last told about decisions on its suggestions (see describeConversation). */
  reportedDecisions?: Record<string, string> | null;
  /** Attachments a resumed thread already holds (name → hash): their text is not sent again. */
  heldAttachments?: Record<string, string> | null;
}

/** Live events from a one-shot CLI run: the agent stream events plus how much of the reply has streamed so far. */
export type CliStreamEvent = AgentEvent | { kind: "output"; chars: number };

export interface CliTranscript {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Why the sidecar ended the process early (user stop, timeout, output cap), or null when it exited on its own. */
  ended: string | null;
}

interface AiRunOptions {
  signal?: AbortSignal;
  /** Resolved tool access for this run (see resolveToolAccess). */
  toolAccess?: AiToolAccess;
  /** Image files to hand the CLI as image inputs (Codex -i). */
  imagePaths?: string[];
  /** Called with each complete stdout line as it arrives (JSONL streaming). */
  onStdoutLine?: (line: string) => void;
  /** Receives parsed stream events while the provider is still running. */
  onStreamEvent?: (event: CliStreamEvent) => void;
  /** Called once with everything the process wrote, when it exits (diagnostics). */
  onTranscript?: (transcript: CliTranscript) => void;
  /** Client run id: the running process registers under it so POST /api/ai/steer reaches it. */
  runId?: string | null;
  /** How a Codex run went: through the app-server (compaction is reported) or `codex exec`. */
  onCodexTransport?: (transport: "app-server" | "exec") => void;
}

export interface AiProgressSnapshot {
  provider: string;
  stage: string;
  /** True when the stage describes a tool call (counted as one in the conversation). */
  tool?: boolean;
  requestedBy: string | null;
  passIndex: number | null;
  passTotal: number | null;
  startedAt: string;
  updatedAt: string;
  /** Configured provider timeout, or null when the run has no time limit. */
  timeoutMs: number | null;
  /** Suggestions the model has finished while the turn still runs: previews, checked like the final ones. */
  drafts?: AiSuggestion[];
  /** The client run id of the request this is about, so each pane shows only its own run. */
  runId?: string | null;
}

// Progress of every run in flight. Runs are independent: a Word pane, a
// Google Doc and the web app (or two documents) each run at once, and each
// pane shows its own run's progress (matched by runId). The UI polls
// GET /api/ai/progress and listens on /events while a request is in flight,
// so long CLI calls show live stages instead of a frozen spinner.
export interface QueuedAiRequest {
  provider: string;
  requestedBy: string | null;
  runId?: string | null;
}

interface RunSlot {
  entry: QueuedAiRequest;
  progress: AiProgressSnapshot | null;
}

const runSlots = new Set<RunSlot>();
// The run a progress update belongs to, carried through the run's async calls.
const runContext = new AsyncLocalStorage<RunSlot>();
/** Set while one of several parallel drafts runs (parallelDraftsProvider). */
const draftContext = new AsyncLocalStorage<{ index: number; total: number }>();

/** One run's progress (by runId), or, without a runId, the most recently updated run's. */
export function getAiProgress(runId?: string | null): AiProgressSnapshot | null {
  if (runId) {
    return [...runSlots].find((slot) => slot.entry.runId === runId)?.progress ?? null;
  }
  return getAiRuns()[0] ?? null;
}

/** Every run in flight that has reported progress, most recently updated first. */
export function getAiRuns(): AiProgressSnapshot[] {
  return [...runSlots]
    .map((slot) => slot.progress)
    .filter((progress): progress is AiProgressSnapshot => progress !== null)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function publishAiState(slot: RunSlot | null): void {
  broadcastAiProgress(slot?.progress ?? null, getAiRuns());
}

/**
 * Run one AI request in its own progress slot. Callbacks that fire from
 * outside the request (a shared CLI server, an HTTP route) must be wrapped
 * with `bindToRun` where they are created, so their progress lands here.
 */
async function runAiRequest<T>(entry: QueuedAiRequest, run: () => Promise<T>): Promise<T> {
  const slot: RunSlot = { entry, progress: null };
  runSlots.add(slot);
  try {
    return await runContext.run(slot, run);
  } finally {
    runSlots.delete(slot);
    publishAiState(null);
  }
}

/** Keep a callback attached to the current run when something outside the run calls it. */
export function bindToRun<A extends unknown[], R>(callback: (...args: A) => R): (...args: A) => R {
  return AsyncResource.bind(callback);
}

function setAiProgress(provider: string, rawStage: string, pass?: { index: number; total: number }, requestedBy?: string | null, tool = false): void {
  const slot = runContext.getStore();
  if (!slot) {
    return;
  }
  const draft = draftContext.getStore();
  const stage = draft ? `Draft ${draft.index} of ${draft.total}: ${rawStage}` : rawStage;
  const now = new Date().toISOString();
  const current = slot.progress;
  slot.progress = {
    provider,
    stage,
    ...(tool ? { tool: true } : {}),
    requestedBy: requestedBy ?? current?.requestedBy ?? null,
    passIndex: pass?.index ?? null,
    passTotal: pass?.total ?? null,
    startedAt: current?.startedAt ?? now,
    updatedAt: now,
    timeoutMs: cliTimeoutMs() || null,
    ...(current?.drafts?.length ? { drafts: current.drafts } : {}),
    runId: slot.entry.runId ?? null
  };
  publishAiState(slot);
}

/** Show suggestions finished mid-turn to every client, alongside the stage. */
function setAiProgressDrafts(drafts: AiSuggestion[]): void {
  const slot = runContext.getStore();
  // A parallel draft's edits are candidates for the final pass, not cards yet.
  if (!slot?.progress || draftContext.getStore()) {
    return;
  }
  slot.progress = { ...slot.progress, drafts, updatedAt: new Date().toISOString() };
  publishAiState(slot);
}

function clearAiProgress(): void {
  const slot = runContext.getStore();
  if (!slot) {
    return;
  }
  slot.progress = null;
  publishAiState(null);
}

/**
 * Claude Code validates --json-schema with a validator that does not know the
 * 2020-12 meta-schema URI and rejects any schema naming it ("no schema with
 * key or ref"), which failed every Claude one-shot request (parallel drafts'
 * final pass, the smoke test). The schema is the same without the URI.
 */
export function withoutMetaSchema<T extends { $schema?: unknown }>(schema: T): Omit<T, "$schema"> {
  const { $schema: _metaSchema, ...rest } = schema;
  return rest;
}

export const AI_RESPONSE_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  additionalProperties: false,
  properties: {
    message: {
      type: "string",
      description: "A brief summary of what was proposed."
    },
    suggestions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          title: {
            type: "string"
          },
          original: {
            type: "string",
            minLength: 1,
            description: "Exact source text copied verbatim from the provided Text block, including any emphasis markers (**bold**, *italic*, __underline__, ==highlight==) and suggested-edit markers ({++inserted++}, {--deleted--}) exactly as shown."
          },
          replacement: {
            type: "string",
            description: "Replacement text that preserves meaning unless the instruction asks otherwise. Emphasis markers in it set bold/italic/underline/highlight on the new text; leave them out to remove the original's emphasis. An empty string proposes DELETING the original — never invent filler text to stand in for a deletion."
          },
          rationale: {
            type: "string"
          },
          confidence: {
            type: "number",
            minimum: 0,
            maximum: 1
          },
          imageIndex: {
            type: ["integer", "null"],
            description: "Only for an image replacement: the 0-based index of the document image to replace (see the Document images list). null for text edits."
          },
          imageFile: {
            type: ["string", "null"],
            description: "Only for an image replacement or insert: absolute path of the PNG/JPEG/GIF/WebP file. null for text edits."
          },
          imageAction: {
            type: ["string", "null"],
            enum: ["replace", "insert", "delete", null],
            description: "Only for an image change: replace image imageIndex with imageFile, insert imageFile as a new figure after the paragraph holding `original`, or delete image imageIndex. null otherwise."
          },
          imageCaption: {
            type: ["string", "null"],
            description: "Only for an image insert: the caption paragraph placed below the new figure (e.g. \"Figure 3. …\"), or null for none."
          },
          tableAction: {
            type: ["string", "null"],
            enum: ["insert", "replace", "delete", null],
            description: "Only for a table change: insert a new table after the paragraph holding `original`, or replace/delete the table `tableIndex`. null otherwise."
          },
          tableIndex: {
            type: ["integer", "null"],
            description: "Only for replace/delete: the 0-based index of the table (see the Document tables list). null otherwise."
          },
          tableRows: {
            type: ["array", "null"],
            items: { type: "array", items: { type: "string" } },
            description: "Only for insert/replace: the COMPLETE grid the table should hold, row by row, each row an array of cell texts (header row first). Unchanged cells are copied exactly. null otherwise."
          },
          tableHeader: {
            type: ["boolean", "null"],
            description: "Only for insert: true when the first row is a header row. null otherwise."
          }
        },
        required: ["title", "original", "replacement", "rationale", "confidence", "imageIndex", "imageFile", "imageAction", "imageCaption", "tableAction", "tableIndex", "tableRows", "tableHeader"]
      }
    }
  },
  required: ["message", "suggestions"]
} as const;

const CLAUDE_RESPONSE_SCHEMA = withoutMetaSchema(AI_RESPONSE_SCHEMA);

export async function proposeChanges(request: AiRequest, options: AiRunOptions = {}): Promise<AiResponse> {
  if (!request.instruction.trim()) {
    return {
      message: "Give me a revision goal first, then I can propose a focused change.",
      provider: request.provider,
      suggestions: []
    };
  }

  if (request.provider === "demo") {
    return withModelOptions(request, linkRevision(request, { ...demoProvider(request), agentSessionId: request.agentSessionId ?? null }));
  }

  const provider = request.provider as CliProviderName;
  return linkRevision(request, await runAiRequest(
    { provider, requestedBy: request.requestedBy ?? null, runId: request.runId ?? options.runId ?? null },
    () => {
      // Stopped before it started (Stop button or a closed tab aborted the HTTP request): don't burn a CLI run.
      if (options.signal?.aborted) {
        throw new Error("The request was canceled before it started.");
      }
      return (request.parallelDrafts ?? 0) >= 2 ? parallelDraftsProvider(provider, request, options) : cliProvider(provider, request, options);
    }
  ));
}

export const MAX_PARALLEL_DRAFTS = 4;
const DRAFT_TEXT_LIMIT = 1_500;

/**
 * Opt-in parallel drafts: the request runs N times at once, each draft on its
 * own (fresh session, no vetting, no live cards), then one final pass sees
 * every draft's edits and returns the final set, keeping the best edit for a
 * passage or combining several. The final pass is an ordinary one-shot reply,
 * so its suggestions are checked against the document and vetted sentence by
 * sentence like any other.
 */
async function parallelDraftsProvider(provider: CliProviderName, request: AiRequest, options: AiRunOptions): Promise<AiResponse> {
  const total = Math.max(2, Math.min(MAX_PARALLEL_DRAFTS, Math.round(request.parallelDrafts ?? 2)));
  const requestedBy = request.requestedBy ?? null;
  setAiProgress(provider, `Drafting ${total} alternatives in parallel`, undefined, requestedBy);
  const draftRequest: AiRequest = { ...request, parallelDrafts: null, agentSessionId: null };
  const drafts = await Promise.all(Array.from({ length: total }, (_, index) =>
    draftContext.run({ index: index + 1, total }, async (): Promise<AiResponse> => {
      try {
        // No runId: steering targets one turn, and these are N; Stop still reaches all through the signal.
        return await cliProvider(provider, draftRequest, { ...options, runId: null });
      } catch (error) {
        return { provider, message: `Draft ${index + 1} failed: ${error instanceof Error ? error.message : String(error)}`, suggestions: [] };
      }
    })
  ));
  throwIfAborted(provider, options.signal);
  const withEdits = drafts.filter((draft) => draft.suggestions.some((suggestion) => (suggestion.kind ?? "text") === "text"));
  if (!withEdits.length) {
    // Nothing to choose among: an answer to a question, or no edits at all.
    return { ...drafts[0], agentSessionId: request.agentSessionId ?? null, message: `${drafts[0].message}\n\n(${total} drafts ran in parallel; none proposed an edit.)` };
  }
  const finalProvider = parallelFinalProvider(provider);
  setAiProgress(provider, `Choosing among ${total} drafts`, undefined, requestedBy);
  const finalRequest: AiRequest = {
    ...request,
    provider: finalProvider,
    parallelDrafts: null,
    userInstruction: request.instruction,
    instruction: parallelDraftsInstruction(request.instruction, drafts),
    agentSessionId: finalProvider === "codex" ? request.agentSessionId ?? null : null
  };
  const candidates = drafts.reduce((sum, draft) => sum + draft.suggestions.length, 0);
  let final: AiResponse;
  let finalError: string | null = null;
  try {
    final = await oneShotCliProvider(finalProvider, finalRequest, options);
  } catch (error) {
    finalError = error instanceof Error ? error.message : String(error);
    final = { provider: finalProvider, message: "", suggestions: [] };
  }
  // The final pass failing must not cost the drafts: fall back to the draft with the most edits.
  if (!options.signal?.aborted && (finalError || (!final.suggestions.length && /could not complete this request/i.test(final.message)))) {
    const best = withEdits.reduce((top, draft) => (draft.suggestions.length > top.suggestions.length ? draft : top));
    const reason = formatCliDiagnostic(finalError ?? final.message).slice(0, 300);
    return {
      ...best,
      provider,
      agentSessionId: request.agentSessionId ?? null,
      message: `${best.message}\n\n(${total} drafts ran in parallel, but the final pass that combines them failed: ${reason} This is the draft with the most edits, ${drafts.indexOf(best) + 1} of ${total}, without the final pass's sentence vetting.)`
    };
  }
  return {
    ...final,
    provider,
    // A Claude or Antigravity session from earlier turns stays the conversation's session.
    agentSessionId: finalProvider === "codex" ? final.agentSessionId ?? request.agentSessionId ?? null : request.agentSessionId ?? null,
    message: `${final.message}\n\n(${total} drafts ran in parallel and proposed ${candidates} edit${candidates === 1 ? "" : "s"}; a final pass chose or combined them.)`
  };
}

export function parallelDraftsInstruction(userInstruction: string, drafts: AiResponse[]): string {
  const clip = (text: string) => (text.length > DRAFT_TEXT_LIMIT ? `${text.slice(0, DRAFT_TEXT_LIMIT - 1)}…` : text);
  const letter = (index: number) => String.fromCharCode(65 + index);
  return [
    `The author asked: ${JSON.stringify(userInstruction)}`,
    "",
    `${drafts.length} independent drafts each answered this request without seeing one another. Decide the final suggestions:`,
    "- For each passage, keep the best draft's edit, or combine the strongest parts of several drafts into one edit.",
    "- Drop edits that are wrong, unsupported by the document, redundant, or not asked for. Add nothing no draft proposed, except what a combination needs to read correctly.",
    "- Copy each original verbatim from the document. Where drafts edit overlapping passages, return one edit for that passage.",
    "- In the message, answer the author as the drafts did, and say in one sentence which drafts you drew on and why.",
    "",
    ...drafts.flatMap((draft, index) => [
      `Draft ${letter(index)}. Its message: ${JSON.stringify(clip(draft.message))}`,
      ...(draft.suggestions.length
        ? draft.suggestions.map((suggestion, item) => `  ${letter(index)}${item + 1}. ${suggestion.commentOnly ? "[comment] " : ""}${suggestion.title}\n     original: ${JSON.stringify(clip(suggestion.original))}\n     replacement: ${JSON.stringify(clip(suggestion.replacement))}\n     rationale: ${JSON.stringify(clip(suggestion.rationale))}`)
        : ["  (no edits)"]),
      ""
    ])
  ].join("\n");
}

export async function smokeTestProvider(provider: CliProviderName): Promise<ProviderSmokeResponse> {
  const startedAt = Date.now();
  const response = await cliProvider(provider, {
    provider,
    instruction: "Smoke test this local provider by making the selected sentence shorter. Return one exact-source suggestion.",
    writingStyle: "off",
    mode: "selection",
    documentHtml: `<p>${SMOKE_TEST_TEXT}</p>`,
    documentText: SMOKE_TEST_TEXT,
    selection: {
      from: 1,
      to: SMOKE_TEST_TEXT.length + 1,
      text: SMOKE_TEST_TEXT
    }
  });
  const safeSuggestions = response.suggestions.filter((suggestion) =>
    containsAnchoredText(SMOKE_TEST_TEXT, suggestion.original)
    && normalizeWhitespace(suggestion.original) !== normalizeWhitespace(suggestion.replacement)
  );
  const ok = safeSuggestions.length > 0;

  return {
    provider,
    ok,
    message: ok
      ? `${providerLabel(provider)} returned ${safeSuggestions.length} exact-source suggestion${safeSuggestions.length === 1 ? "" : "s"}.`
      : response.message,
    latencyMs: Date.now() - startedAt,
    suggestionCount: safeSuggestions.length
  };
}

function demoProvider(request: AiRequest): AiResponse {
  const source = request.mode === "selection" && request.selection?.text.trim()
    ? request.selection.text
    : pickGlobalTarget(request.documentText);
  const replacement = reviseText(source, request.instruction);

  const suggestion: AiSuggestion = {
    id: randomUUID(),
    title: request.mode === "selection" ? "Revise selected passage" : "Tighten opening passage",
    original: source,
    replacement,
    rationale: buildRationale(request.instruction, request.mode),
    confidence: 0.74,
    target: request.mode,
    range: request.mode === "selection" ? request.selection ?? null : null,
    status: "pending"
  };

  const suggestions = source.trim() && source !== replacement ? [suggestion] : [];

  return {
    provider: "demo",
    message: suggestions.length
      ? `I drafted one ${request.mode === "selection" ? "selection-specific" : "document-level"} change. Review it before applying.`
      : "I did not find a useful change for that instruction. Try selecting a more specific passage or changing the revision goal.",
    suggestions
  };
}

function pickGlobalTarget(documentText: string): string {
  const paragraphs = documentText
    .split(/\n{2,}|\r?\n/)
    .map((part) => part.trim())
    .filter(Boolean);
  return paragraphs.find((paragraph) => paragraph.length > 60) ?? paragraphs[0] ?? documentText.trim().slice(0, 500);
}

function reviseText(source: string, instruction: string): string {
  const wantsShort = /short|tight|concise|trim|punch/i.test(instruction);
  const wantsWarm = /warm|friendly|human|conversational/i.test(instruction);
  const wantsFormal = /formal|professional|polish/i.test(instruction);

  let revised = source
    .replace(/[^\S\r\n]+/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\b(really|very|basically|actually|just)\b\s*/gi, "")
    .trim();

  if (wantsShort) {
    revised = revised
      .replace(/\bin order to\b/gi, "to")
      .replace(/\bdue to the fact that\b/gi, "because")
      .replace(/\bat this point in time\b/gi, "now")
      .replace(/\ba sentence or paragraph\b/gi, "a passage")
      .replace(/\bthe proposed edit\b/gi, "the edit")
      .replace(/\bbefore accepting it\b/gi, "before accepting");
  }

  if (wantsWarm && revised) {
    revised = reviseParagraphs(revised, (paragraph) => {
      const warmer = paragraph.replace(/^The /, "This ");
      return `${warmer.replace(/[.!?]?$/, "")}.`;
    });
  }

  if (wantsFormal && revised) {
    revised = revised
      .replace(/\bkinda\b/gi, "somewhat")
      .replace(/\bgonna\b/gi, "going to")
      .replace(/\bwanna\b/gi, "want to");
  }

  return revised || source;
}

function reviseParagraphs(value: string, revise: (paragraph: string) => string): string {
  return value
    .split(/(\n+)/)
    .map((part) => part.includes("\n") ? part : revise(part))
    .join("");
}

function buildRationale(instruction: string, mode: AiRequest["mode"]): string {
  const scope = mode === "selection" ? "the selected text" : "the first substantive passage";
  return `Applies your instruction to ${scope}, removing filler and smoothing phrasing while preserving the original meaning. Instruction: "${instruction.trim()}".`;
}

async function cliProvider(provider: CliProviderName, request: AiRequest, options: AiRunOptions = {}): Promise<AiResponse> {
  if (provider !== "claude") {
    return cliProviderOnce(provider, request, options);
  }
  // Claude runs on the first account with room (server/claude-accounts.ts) and
  // moves on to the next, conversation and all, when one is out of usage or not signed in.
  const { outcome, account, movedFrom, signedOut, waiting } = await onClaudeAccounts(
    request.agentSessionId ?? null,
    (sessionId) => cliProviderOnce(provider, { ...request, agentSessionId: sessionId }, options),
    (response) => !response.suggestions.length && /could not complete this request/i.test(response.message) ? response.message : null,
    { model: request.modelOptions?.model?.trim() || null }
  );
  return withClaudeAccountNote(withFirstRoom(outcome, account, waiting), account, movedFrom, waiting, signedOut);
}

/**
 * A run every account turned down for its limit says which account has room
 * again first, when that is not the account whose answer it shows.
 */
function withFirstRoom(response: AiResponse, account: ClaudeAccount, waiting: ClaudeWaiting[]): AiResponse {
  if (response.suggestions.length || !/could not complete this request/i.test(response.message) || !isClaudeLimitText(response.message)) {
    return response;
  }
  const first = waiting
    .filter((entry): entry is ClaudeWaiting & { until: number } => !entry.signedOut && entry.until !== null)
    .sort((a, b) => a.until - b.until)[0];
  // The answering account's own words already say when it resets.
  if (!first || first.account.label === account.label) {
    return response;
  }
  const when = new Date(first.until).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return { ...response, message: `${response.message} Every Claude account is at its limit for this model; ${first.account.label} has room again first, ${when}.` };
}

/** Says in the reply's activity which Claude account ran it, when it was not the default login, and why. */
function withClaudeAccountNote(response: AiResponse, account: ClaudeAccount, movedFrom: ClaudeAccount[], waiting: ClaudeWaiting[] = [], signedOut: ClaudeAccount[] = []): AiResponse {
  if (!account.dir && !account.keyFile && !movedFrom.length) {
    return response;
  }
  const reasons: string[] = [];
  const named = (list: ClaudeAccount[]) => list.map((entry) => entry.label).join(", ");
  const limited = movedFrom.filter((entry) => !signedOut.includes(entry));
  if (limited.length) {
    reasons.push(`${named(limited)} ${limited.length === 1 ? "is" : "are"} at the usage limit`);
  }
  const notSignedIn = [...signedOut, ...waiting.filter((entry) => entry.signedOut && entry.account.label !== account.label).map((entry) => entry.account)];
  if (notSignedIn.length) {
    reasons.push(`Claude Code is not signed in to ${named(notSignedIn)}`);
  }
  for (const { account: skipped, until, signedOut: notIn } of waiting) {
    if (notIn || movedFrom.some((entry) => entry.label === skipped.label) || skipped.label === account.label) continue;
    reasons.push(`${skipped.label} is at its usage limit${until ? ` until ${new Date(until).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : ""}`);
  }
  const why = reasons.length ? ` (${reasons.join("; ")})` : "";
  return { ...response, claudeAccount: account.label, activity: [...(response.activity ?? []), { at: new Date().toISOString(), kind: "status", summary: `Ran on the Claude account ${account.label}${why}.` }] };
}

async function cliProviderOnce(provider: CliProviderName, request: AiRequest, options: AiRunOptions = {}): Promise<AiResponse> {
  if (!isCliExecutionEnabled()) {
    return {
      provider,
      message: `The ${provider} adapter is configured but local CLI execution is disabled. ${cliEnablementDiagnostic()}. Restart the sidecar with local CLI execution enabled.`,
      suggestions: []
    };
  }
  return withModelOptions(request, cliEngine(provider) === "oneshot"
    ? await oneShotCliProvider(provider, request, options)
    : await agenticCliProvider(provider, request, options));
}

/**
 * The engine a CLI provider runs on: WRITER_AI_ENGINE when set, else the
 * per-provider default (docs/agentic-ai.md). Claude and Antigravity run the
 * agentic engine (Writer's MCP tools). Codex stays on the one-shot pipeline:
 * codex 0.142's non-interactive `exec` cancels MCP tool calls through an
 * approval elicitation no config override disables ("user cancelled MCP tool
 * call"), so its agentic mode is opt-in via WRITER_AI_ENGINE=agentic until a
 * codex release fixes that.
 */
function cliEngine(provider: CliProviderName, env: NodeJS.ProcessEnv = process.env): "oneshot" | "agentic" {
  // Antigravity has no one-shot mode in Writer: it only takes the agentic engine (ACP).
  if (provider === "antigravity") {
    return "agentic";
  }
  const engine = env.WRITER_AI_ENGINE?.trim().toLowerCase();
  if (engine === "oneshot" || engine === "agentic") {
    return engine;
  }
  return provider === "codex" ? "oneshot" : "agentic";
}

/**
 * Whether a message sent while this request runs can reach the model inside
 * the same reply (server/steering.ts). Only two sessions take input mid-turn:
 * Claude's agentic session (a stream-json input line) and Codex's app-server
 * (`turn/steer`, which serves Codex's one-shot replies). Antigravity over ACP,
 * a one-shot Claude reply, agentic Codex (`codex exec`) and the demo provider
 * cannot, so a message sent meanwhile goes out as the next turn. Parallel
 * drafts carry no run id; only their final pass can take it.
 */
export function takesMidTurnInput(request: Pick<AiRequest, "provider" | "parallelDrafts">, env: NodeJS.ProcessEnv = process.env): boolean {
  const provider = request.provider;
  if (provider !== "codex" && provider !== "claude" && provider !== "antigravity") {
    return false;
  }
  if ((request.parallelDrafts ?? 0) >= 2) {
    // The final pass is one-shot: steerable only on Codex's app-server.
    return parallelFinalProvider(provider) === "codex" && codexTransport(env) === "app-server";
  }
  const engine = cliEngine(provider, env);
  if (provider === "claude") {
    return engine === "agentic";
  }
  if (provider === "codex") {
    return engine === "oneshot" && codexTransport(env) === "app-server";
  }
  return false;
}

/** Who runs parallel drafts' final pass: Antigravity has no one-shot mode, so Codex, else Claude. */
function parallelFinalProvider(provider: CliProviderName): CliProviderName {
  return provider === "antigravity"
    ? (["codex", "claude"] as CliProviderName[]).find((candidate) => resolveCliCommand(candidate).available) ?? provider
    : provider;
}

/**
 * The request's tool access, else the sidecar default (WRITER_TOOL_ACCESS),
 * else "full": Writer runs the same CLI the user runs by hand, with the same
 * tools, unless they choose to narrow it.
 */
export function resolveToolAccess(request: Pick<AiRequest, "toolAccess">, env: NodeJS.ProcessEnv = process.env): AiToolAccess {
  if (isAiToolAccess(request.toolAccess)) {
    return request.toolAccess;
  }
  const configured = env.WRITER_TOOL_ACCESS?.trim().toLowerCase();
  return isAiToolAccess(configured) ? configured : DEFAULT_AI_TOOL_ACCESS;
}

/** Echo the model override a run was made with so the UI can label the result. */
function withModelOptions(request: AiRequest, response: AiResponse): AiResponse {
  return request.modelOptions ? { ...response, modelOptions: request.modelOptions } : response;
}

// The CLI runs as an agent locked to this run's MCP tools: it reads the
// document through windowed reads/search, stages suggestions through the
// validated staging tool (rejections come back with reasons it can act on),
// and finishes with a short summary. Suggestions accumulate in the run
// context, so a timeout or failure still returns everything staged so far —
// the same salvage behavior coverage passes had.
async function agenticCliProvider(provider: CliProviderName, request: AiRequest, options: AiRunOptions = {}): Promise<AiResponse> {
  const run = createAgentRun(request);
  // Staging arrives through the MCP server's HTTP route, outside this run: keep it attached.
  run.onStaged = bindToRun((staged: AiSuggestion[]) => setAiProgressDrafts(staged));
  // Parallel drafts are vetted once, after the final pass has chosen among them.
  const vetRunner = vettingEnabled() && !draftContext.getStore() ? vettingCliRunner(provider) : null;
  if (vetRunner) {
    run.vetting = {
      vetter: cliSentenceVetter(vetRunner, request.modelOptions ?? null),
      signal: options.signal,
      onProgress: bindToRun((done: number, total: number) => {
        setAiProgress(provider, `Vetting changed sentences one by one (${done} of ${total})`, undefined, request.requestedBy ?? null);
      })
    };
  }
  try {
    throwIfAborted(provider, options.signal);
    setAiProgress(provider, `The ${providerLabel(provider)} agent is starting`, undefined, request.requestedBy ?? null);
    const toolAccess = resolveToolAccess(request);
    const runTurnAs = (sessionId: string | null, antigravityAccount: AntigravityAccount | null) => runAgentTurn({
      provider,
      prompt: buildAgentTaskPrompt({ ...request, toolAccess, ...(sessionId ? {} : { agentSessionId: null }) }, run, sessionId ? conversationStore().threadDecisions(sessionId) : null),
      runUrl: agentRunUrl(run.id),
      workspaceDir: cliWorkspaceDir(),
      env: cliChildEnv(provider, toolAccess),
      sessionId,
      toolAccess,
      modelOptions: request.modelOptions ?? null,
      signal: options.signal,
      runId: options.runId ?? null,
      antigravityAccount,
      onEvent: (event) => {
        recordActivity(run, event);
        applyAgentProgress(provider, request, event);
      }
    });
    // Antigravity goes on with another account when the one it is on is out of quota (antigravity-accounts.ts).
    const runTurn = async (sessionId: string | null) => provider === "antigravity"
      ? (await onAntigravityAccounts({
        model: request.modelOptions?.model?.trim() || null,
        toolAccess,
        canSwitch: () => !run.staged.length && !options.signal?.aborted,
        onNote: (note) => {
          recordAgentActivity(run, { kind: "status", summary: note });
          setAiProgress(provider, note, undefined, request.requestedBy ?? null);
        }
      }, (account, session) => runTurnAs(session, account), sessionId)).result
      : runTurnAs(sessionId, null);
    let result: Awaited<ReturnType<typeof runAgentTurn>>;
    const resumeId = request.agentSessionId ?? null;
    try {
      result = await runTurn(resumeId);
    } catch (error) {
      if (!resumeId || options.signal?.aborted || !isMissingSessionError(error instanceof Error ? error.message : String(error))) {
        throw error;
      }
      result = await retryWithoutSession(provider, request, run, runTurn);
    }
    if (resumeId && !result.ok && isMissingSessionError(result.text) && !options.signal?.aborted) {
      result = await retryWithoutSession(provider, request, run, runTurn);
    }
    const suggestions = [...run.staged];
    if (result.ok && result.sessionId) {
      // The session now holds the conversation as of these decisions.
      conversationStore().recordThreadDecisions(result.sessionId, conversationDecisionStates(request));
    }
    // The agent's answer is shown whole; only a failure's output is trimmed like a diagnostic.
    const summary = (result.ok ? agentReplyText(result.text) : formatCliDiagnostic(result.text)) || defaultAgentSummary(suggestions.length);
    return {
      provider,
      activity: [...run.activity],
      message: result.ok
        ? summary
        // A completed-but-failed turn (e.g. claude emits an "out of usage
        // credits" result after its opening sentence) must name the cause AND
        // the fix — otherwise it reads as "the agent said one line then stopped".
        : `${providerLabel(provider)} could not complete this request: ${summary}${cliFailureGuidance(result.text)}${suggestions.length ? ` The ${suggestions.length} suggestion${suggestions.length === 1 ? "" : "s"} staged before the failure ${suggestions.length === 1 ? "is" : "are"} included.` : ""}`,
      suggestions,
      agentSessionId: result.sessionId ?? request.agentSessionId ?? null
    };
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const suggestions = [...run.staged];
    if (suggestions.length && options.signal?.aborted) {
      return { ...stoppedResponse(provider, suggestions), activity: [...run.activity], agentSessionId: request.agentSessionId ?? null };
    }
    if (suggestions.length) {
      return {
        provider,
        message: `The ${provider} agent stopped early (${formatCliDiagnostic(rawMessage)}), but the ${suggestions.length} suggestion${suggestions.length === 1 ? "" : "s"} it staged ${suggestions.length === 1 ? "is" : "are"} kept.${cliFailureGuidance(rawMessage)}`,
        suggestions,
        agentSessionId: request.agentSessionId ?? null
      };
    }
    return {
      provider,
      message: `The ${provider} CLI could not complete this request: ${formatCliDiagnostic(rawMessage)}${cliFailureGuidance(rawMessage)}`,
      suggestions: []
    };
  } finally {
    deleteAgentRun(run.id);
    clearAiProgress();
  }
}

/**
 * A CLI session can vanish (the CLI was updated, its store pruned, or the
 * pane kept an id from another machine). Rather than failing the turn, start
 * a fresh session — the request's conversation digest carries the context.
 */
async function retryWithoutSession(
  provider: CliProviderName,
  request: AiRequest,
  run: AgentRunContext,
  runTurn: (sessionId: string | null) => ReturnType<typeof runAgentTurn>
): ReturnType<typeof runAgentTurn> {
  recordAgentActivity(run, { kind: "status", summary: "Earlier session is gone — starting a fresh one with the conversation digest" });
  setAiProgress(provider, "Earlier session is gone — starting a fresh one", undefined, request.requestedBy ?? null);
  return runTurn(null);
}

function isMissingCodexThreadError(text: string): boolean {
  return isMissingSessionError(text) || /no (?:recorded )?session|session (?:file )?(?:not|could not be) (?:found|loaded|read)|failed to (?:load|resume) (?:the )?(?:session|thread)|thread(?: id)? [^\n]{0,40}(?:not found|does not exist|unknown)/i.test(text);
}

export function isMissingSessionError(text: string): boolean {
  return /no conversation found|conversation (was )?not found|session[^.\n]{0,40}(not found|does not exist|expired|invalid|unknown)|unknown session|thread[^.\n]{0,40}(not found|does not exist)|invalid session id|could not resume|failed to resume|cannot resume/i.test(text);
}

function agentRunUrl(runId: string): string {
  const port = Number(process.env.WRITER_SIDECAR_PORT || 8787);
  return `http://127.0.0.1:${port}/api/agent-run/${runId}`;
}

function defaultAgentSummary(stagedCount: number): string {
  return stagedCount
    ? `Staged ${stagedCount} suggestion${stagedCount === 1 ? "" : "s"} for review.`
    : "No suggestions were staged for that instruction.";
}

const CONVERSATION_PROMPT_TURNS = 8;

/**
 * The chat so far, as the agent should see it: earlier requests, its earlier
 * replies, and — the part no CLI transcript contains — what the user did with
 * each staged suggestion. Applied/dismissed decisions are the strongest
 * feedback signal there is, so they are always included even when the
 * provider session is being resumed.
 */
/** Each suggestion's decision state as the conversation digest has it, keyed by suggestion. */
export function conversationDecisionStates(request: AiRequest): Record<string, string> {
  const states: Record<string, string> = {};
  for (const turn of request.conversation ?? []) {
    for (const decision of turn.decisions ?? []) {
      states[`${decision.ref ?? ""}|${decision.title}`] = `${decision.status}|${decision.note ?? ""}`;
    }
  }
  return states;
}

/**
 * The conversation for the prompt. A resumed thread already holds the
 * conversation, so when the ledger knows what it was last told (`reported`)
 * only the user's decisions since then go in; otherwise the recap does.
 */
export function describeConversation(request: AiRequest, reported: Record<string, string> | null = null): string[] {
  const turns = request.conversation ?? [];
  const resumed = Boolean(request.agentSessionId);
  // A resumed session holds only its own turns: what went to another agent,
  // or was stopped before an answer, is not in it.
  const missed = resumed ? turnsMissedBySession(turns, request.provider) : null;
  if (resumed && reported) {
    const since = describeDecisionsSince(request, reported);
    return missed?.length ? [...describeMissedTurns(missed, request.provider), ...since] : since;
  }
  if (!turns.length) {
    return [];
  }
  const recent = turns.slice(-CONVERSATION_PROMPT_TURNS);
  const lines: string[] = ["", resumed
    ? "Conversation so far (you have your own turns in this transcript; turns marked as another agent's, or as stopped, are not in it; the decisions in brackets are what the user did with the suggestions since):"
    : "Conversation so far (oldest first). Follow-up instructions refer to this:"];
  for (const turn of recent) {
    const own = isOwnTurn(turn, request.provider);
    const content = clipForPrompt(turn.content, resumed && own ? 240 : 700);
    if (turn.role === "user") {
      lines.push(`User: ${content}`);
      continue;
    }
    lines.push(`${speakerOf(turn, request.provider)}: ${content}${describeTurnDecisions(turn)}`);
  }
  const pendingCount = recent.flatMap((turn) => turn.decisions ?? []).filter((decision) => decision.status === "pending").length;
  lines.push(`Treat "dismissed" as feedback to avoid similar edits, "applied" as the direction the user wants${pendingCount ? `, and do not re-stage the ${pendingCount} still-pending suggestion${pendingCount === 1 ? "" : "s"}` : ""}. When the new request refers to an earlier suggestion ("make it shorter", "same for Aim 2"), stage a revised version rather than repeating it.`);
  return lines;
}

/** An assistant turn this provider's own session answered (as opposed to another agent, a parallel one, or a stopped request). */
function isOwnTurn(turn: AiConversationTurn, provider: string): boolean {
  return turn.role === "assistant" && !turn.failed && !turn.parallel && (turn.provider ?? provider) === provider;
}

function speakerOf(turn: AiConversationTurn, provider: string): string {
  const who = !turn.provider || turn.provider === provider ? (turn.parallel ? "A parallel agent like you" : "You") : `Another agent (${providerDisplayName(turn.provider)})`;
  return turn.failed ? `${who} (stopped or failed before answering)` : who;
}

function providerDisplayName(provider: string): string {
  return provider === "codex" || provider === "claude" || provider === "antigravity" ? providerLabel(provider) : provider;
}

function describeTurnDecisions(turn: AiConversationTurn): string {
  const decisions = (turn.decisions ?? []).map((decision) => {
    const label = decision.ref ? `${decision.ref} "${decision.title}"` : `"${decision.title}"`;
    const note = decision.note ? ` ("${clipForPrompt(decision.note, 120)}")` : "";
    return `${label} — ${decision.status}${note}`;
  });
  return decisions.length ? ` [${decisions.join("; ")}]` : "";
}

/**
 * The turns a resumed session of `provider` has not seen: everything after
 * its last answer. Null when the client does not say which agent answered
 * (an older pane), so nothing can be told apart.
 */
export function turnsMissedBySession(turns: AiConversationTurn[], provider: string): AiConversationTurn[] | null {
  if (!turns.some((turn) => turn.role === "assistant" && turn.provider)) {
    return null;
  }
  let last = -1;
  turns.forEach((turn, index) => {
    if (isOwnTurn(turn, provider) && turn.provider) {
      last = index;
    }
  });
  // A message sent into one of its running replies is already in its session.
  return turns.slice(last + 1).filter((turn) => !(turn.role === "user" && turn.steeredInto === provider));
}

function describeMissedTurns(missed: AiConversationTurn[], provider: string): string[] {
  const shown = missed.slice(-CONVERSATION_PROMPT_TURNS);
  return [
    "",
    `Since your last turn the conversation went on without you (the user asked another agent, or a request was stopped before it finished). You have not seen ${missed.length > shown.length ? `these, the latest ${shown.length} of ${missed.length} turns` : "these turns"}; follow-ups such as "continue" refer to them:`,
    ...shown.map((turn) => turn.role === "user"
      ? `User: ${clipForPrompt(turn.content, 700)}`
      : `${speakerOf(turn, provider)}: ${clipForPrompt(turn.content, 700)}${describeTurnDecisions(turn)}`)
  ];
}

/** Other agents running on this document at the same time: their parts are theirs. */
export function describeParallelWork(request: AiRequest): string[] {
  const others = (request.parallelWork ?? []).filter((work) => work && typeof work.instruction === "string" && work.instruction.trim());
  if (!others.length) {
    return [];
  }
  return [
    "",
    `Other agents are working on this document at the same time (${others.length}). Leave their parts to them: do not stage changes to passages they were asked about, and stay within what you were asked.`,
    ...others.slice(0, 8).map((work) => `- Asked: ${clipForPrompt(work.instruction, 300)}${work.scope ? ` (about: ${clipForPrompt(work.scope, 200)})` : ""}`)
  ];
}

function describeDecisionsSince(request: AiRequest, reported: Record<string, string>): string[] {
  const changed: string[] = [];
  for (const turn of request.conversation ?? []) {
    for (const decision of turn.decisions ?? []) {
      const key = `${decision.ref ?? ""}|${decision.title}`;
      const state = `${decision.status}|${decision.note ?? ""}`;
      // Still pending and never reported: just staged, and the thread knows it staged it.
      if (reported[key] === state || (decision.status === "pending" && reported[key] === undefined)) {
        continue;
      }
      const label = decision.ref ? `${decision.ref} "${decision.title}"` : `"${decision.title}"`;
      const note = decision.note ? ` ("${clipForPrompt(decision.note, 120)}")` : "";
      changed.push(`- ${label} — ${decision.status}${note}`);
    }
  }
  if (!changed.length) {
    return ["", "Since your last turn the user has not acted on your suggestions (still pending ones stay staged: do not re-stage them)."];
  }
  return [
    "",
    "Since your last turn the user acted on your suggestions (applied edits are in the document changes; treat dismissed as feedback, and do not re-stage pending ones):",
    ...changed
  ];
}

function clipForPrompt(text: string, limit: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length <= limit ? normalized : `${normalized.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

function recordActivity(run: AgentRunContext, event: AgentEvent): void {
  switch (event.kind) {
    case "tool":
      recordAgentActivity(run, { kind: "tool", tool: event.tool, summary: capitalizeFirst(event.summary) });
      break;
    case "status":
      recordAgentActivity(run, { kind: "status", summary: event.detail ?? event.stage });
      break;
    case "thinking":
      recordAgentActivity(run, { kind: "thinking", summary: "Thinking" });
      break;
    case "text":
      recordAgentActivity(run, { kind: "text", summary: "Writing the reply" });
      break;
    default:
      break;
  }
}

function applyAgentProgress(provider: CliProviderName, request: AiRequest, event: AgentEvent): void {
  const requestedBy = request.requestedBy ?? null;
  switch (event.kind) {
    case "status":
      setAiProgress(provider, event.detail ?? event.stage, undefined, requestedBy);
      break;
    case "thinking":
      setAiProgress(provider, "Thinking", undefined, requestedBy);
      break;
    case "tool":
      setAiProgress(provider, capitalizeFirst(event.summary), undefined, requestedBy);
      break;
    case "text":
      setAiProgress(provider, "Writing the summary", undefined, requestedBy);
      break;
    default:
      break;
  }
}

function capitalizeFirst(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

const AGENT_SELECTION_INLINE_LIMIT = 2_000;
const READ_BEYOND_SELECTION = "Reading is NOT limited to the selection: whenever it alone does not tell you enough — a term defined elsewhere, a cross-reference, a question about consistency with another section — read more of the document, up to all of it, before answering. When the request is about the document as a whole, read all of it and stage edits across sections.";
// One-shot providers have no tools, so a selection-scoped prompt carries the
// surrounding document as read-only context: the whole document when it fits
// the budget, otherwise a window around the selection.
const SELECTION_CONTEXT_WINDOW_CHARS = 60_000;

/**
 * Where the user's own Codex and Claude histories live. A Writer run's
 * CODEX_HOME / CLAUDE_CONFIG_DIR can be Writer's copy without that history
 * (cli-home.ts), so "my sessions" would otherwise find Writer's own runs.
 * Said only to a run that can read files, and only for when the user asks.
 */
export function describeUserHistoryLocations(toolAccess: AiToolAccess, home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  if (toolAccess === "document") {
    return [];
  }
  const places: string[] = [];
  const codexSource = resolveWriterCliHome("codex", env, home)?.sourceDir ?? join(home, ".codex");
  for (const leaf of ["sessions", "archived_sessions"]) {
    if (existsSync(join(codexSource, leaf))) {
      places.push(join(codexSource, leaf));
    }
  }
  let entries: string[] = [];
  try {
    entries = readdirSync(home).filter((name) => /^\.claude[\w.-]*$/.test(name)).sort();
  } catch {
    entries = [];
  }
  const claudeHomes = [...entries.map((name) => join(home, name)), ...(env.CLAUDE_CONFIG_DIR?.trim() ? [env.CLAUDE_CONFIG_DIR.trim()] : [])];
  for (const dir of new Set(claudeHomes)) {
    if (existsSync(join(dir, "projects")) && !places.includes(join(dir, "projects"))) {
      places.push(join(dir, "projects"));
    }
  }
  const antigravity = join(home, ".gemini", "antigravity-cli", "conversations");
  if (existsSync(antigravity)) {
    places.push(`${antigravity} (one SQLite file per conversation)`);
  }
  return places.length
    ? [`The user's own agent session histories (Codex, Claude, Antigravity; all projects, not Writer's runs) are in ${places.join(", ")}. Look there only when the user asks about earlier sessions or work; your CLI's own home in this run may be Writer's copy without that history.`]
    : [];
}

function describeToolAccessForAgent(toolAccess: AiToolAccess): string {
  switch (toolAccess) {
    case "full":
      return "The document is reachable ONLY through the `writer` MCP tools — never by editing files. Beyond that you have your usual tools (web, files, shell, your own MCP servers), governed by your normal permission settings; use them whenever they help you answer or verify.";
    case "read":
      return "The document is reachable ONLY through the `writer` MCP tools. You may also search and fetch the web and read files on this machine; nothing else — there is no shell and nothing to write.";
    default:
      return "You interact ONLY through the `writer` MCP tools — there is no filesystem and no shell.";
  }
}

export function buildAgentTaskPrompt(request: AiRequest, run: Pick<AgentRunContext, "maxSuggestions" | "attachments"> & Partial<Pick<AgentRunContext, "images">>, reportedDecisions: Record<string, string> | null = null): string {
  const images = run.images ?? [];
  const selectionText = request.mode === "selection" ? request.selection?.text ?? "" : "";
  const attachmentLines = run.attachments.length
    ? [
        `The user attached ${run.attachments.length} reference file${run.attachments.length === 1 ? "" : "s"} (read them with writer_read_attachment):`,
        ...run.attachments.map((attachment) => imageMimeForName(attachment.name) && !attachment.text
          // A picture (a pasted screenshot, say) has no text to read: it is seen by opening the file.
          ? `- ${attachment.name} (a picture${request.toolAccess !== "document" ? `: open ${attachment.path} with your image-capable file reader to see it` : "; this run cannot open files, so only its name is known"})`
          : `- ${attachment.name} (${(attachment.chars ?? attachment.text.length).toLocaleString()} characters of extracted text${request.toolAccess !== "document" ? `; the original file is at ${attachment.path}${attachment.textPath ? `, its full text at ${attachment.textPath}` : ""}` : ""})`),
        "Attachments are reference material only: `original` must still quote the document, never an attachment."
      ]
    : [];

  return [
    "You are the editing agent embedded in Nebula Writer, revising the user's document.",
    describeToolAccessForAgent(resolveToolAccess(request)),
    ...describeUserHistoryLocations(resolveToolAccess(request)),
    "",
    `The document is ${request.documentText.length.toLocaleString()} characters long.`,
    EMPHASIS_NOTATION_NOTE,
    ...(hasSuggestedEdits(request.documentEmphasis) ? [SUGGESTED_EDIT_NOTATION_NOTE] : []),
    ...(request.mode === "selection"
      ? selectionText.length <= AGENT_SELECTION_INLINE_LIMIT
        ? [
            "The user selected this passage — it is where they are working. Decide from the instruction whether the request is about this passage or about the document as a whole, and act accordingly: edits may land anywhere in the document (say so when they do):",
            "<<<selection",
            selectionText,
            ">>>",
            ...selectionParagraphLines(request),
            READ_BEYOND_SELECTION
          ]
        : ["The user selected a passage (read it with writer_get_selection) — it is where they are working. Decide from the instruction whether the request is about that passage or about the document as a whole, and act accordingly: edits may land anywhere in the document (say so when they do).", FIT_THE_PARAGRAPH, READ_BEYOND_SELECTION]
      : []),
    ...(request.hostContext ? ["", ...describeWordHostContext(request.hostContext, { mode: request.mode, tooling: "mcp" })] : []),
    ...describeConversation(request, reportedDecisions),
    ...describeParallelWork(request),
    ...describeFocus(request.focus, "agentic"),
    "",
    "How to work:",
    "- Read by structure with writer_read_context: { what: \"paragraph\" } is the paragraph at the author's caret (before/after add neighbours), \"section\" the whole section under the nearest heading, \"page\" exactly what is on screen, \"outline\" every heading with offsets, \"document\" the size and outline. The window state is live: the author may move while you work, so re-read before staging when the request says \"here\" or \"this\".",
    "- For anything else, read windows with writer_read_document and locate passages with writer_search_document. Read what the instruction needs: start with the passage in scope, then widen freely — the section, the pages around it, or the entire document (writer_read_context({ what: \"document\" }) returns up to 60,000 characters at once) — whenever the scoped text is not enough to answer well. Never guess at content you could have read.",
    "- If the request is a question about the document rather than a request for edits, read what you need and answer it in your reply; stage nothing, or only commentOnly notes.",
    "- Every change your reply mentions must actually have been staged: if you write that you cut ten passages, ten suggestions exist.",
    "- Propose edits with writer_stage_suggestions, in small batches as you go. Each item's `original` must be copied VERBATIM from the " + (request.mode === "selection" ? "selection" : "document") + " — the tool validates every item and tells you which were rejected and why; fix those and retry.",
    "- Change only what the instruction asks for: carry every other token of original — markers, numbers, labels, links, formulas — into replacement unchanged.",
    "- Keep each original as small as the change allows: the sentence or sentences you change, not the whole paragraph, unless the instruction asks you to rewrite the paragraph. The author often applies other edits to the same paragraph first, and a paragraph-sized original then no longer matches and cannot be applied.",
    ...(vettingEnabled()
      ? ["- Every sentence an edit adds or rewrites is vetted on its own before it is staged (accuracy against the source, logic, language, fit). An edit with a flagged sentence comes back rejected with each objection and a suggested correction: weigh them, combine the corrections into the edit, and stage it again with the same original. Write each sentence so it survives a careful second reading."]
      : []),
    "- Use commentOnly: true for advisory notes that need the author's judgment rather than a text change.",
    "- For broad review requests, spread edits across the document instead of only editing the opening.",
    run.maxSuggestions !== null
      ? `- Stage at most ${run.maxSuggestions} suggestion${run.maxSuggestions === 1 ? "" : "s"} — pick the highest-impact edits.`
      : "- Stage as many high-confidence, non-overlapping suggestions as are genuinely useful; avoid filler edits.",
    ...(request.agentSessionId
      ? ["- This is a follow-up in an ongoing conversation. The document may have changed since your earlier reads — re-verify anchors (writer_search_document) before staging."]
      : []),
    ...attachmentLines,
    ...describeDocumentComments(request.documentComments, { tool: true, status: request.documentCommentsStatus,
      selectionContext: request.mode === "selection" ? matchCommentsToSelection(request.documentText, request.selection, request.documentComments ?? []) : null }),
    ...(images.length
      ? [
          `The document has ${images.length} image${images.length === 1 ? "" : "s"}: ${images.map((image) => documentImageLabel(image)).join("; ")}. writer_list_images gives their file paths — open one with your image reader to see it. To replace one, write a new PNG/JPEG/GIF/WebP file and call writer_stage_image_replacement; the reviewer sees before/after previews.`
        ]
      : []),
    "To add a figure (a chart or diagram you produce — write the PNG to your workspace — or an image the user attached), call writer_stage_figure with action \"insert\", the file, the paragraph it should follow, and a caption; action \"delete\" removes an image.",
    (request.documentTables ?? []).length
      ? `The document has ${request.documentTables!.length} table${request.documentTables!.length === 1 ? "" : "s"}: ${request.documentTables!.map((table) => documentTableLabel(table)).join("; ")}. writer_list_tables gives their cells as grids; writer_stage_table_edit inserts a new table, rewrites one (pass the complete new grid — Writer applies only the difference: changed cells, added/removed rows and columns) or deletes one.`
      : "To add a table (budgets, timelines, comparisons), call writer_stage_table_edit with action \"insert\".",
    "",
    ...(resolveToolAccess(request) === "full"
      ? ["Your reply ends the run: commands still running in the background are stopped when you reply, and nothing you do after it reaches the user. Wait for any command whose result you need before replying."]
      : []),
    ...writingStyleLines(request),
    "",
    "When finished, write a short reply that organizes what you staged. Format: a line starting with `## ` opens a section (e.g. `## Significance`, `## Aim 2 approach`); one or two plain sentences of context; then each suggestion's ref from writer_stage_suggestions on its own line, like `[S3]`, in the order the user should review them. The user's pane shows each suggestion card exactly where you place it and offers Apply-all per section, so reference every staged suggestion once and do not repeat the suggestion text. If nothing was safe to stage, say why in 1-2 sentences.",
    "",
    "User request:",
    request.instruction
  ].filter((line): line is string => line !== null && line !== undefined).join("\n");
}

async function oneShotCliProvider(provider: CliProviderName, request: AiRequest, options: AiRunOptions = {}): Promise<AiResponse> {
  let reporter: OneShotProgressReporter | null = null;
  try {
    throwIfAborted(provider, options.signal);
    if (shouldUseCoveragePasses(request)) {
      return await vetOneShotReply(provider, request, await runCoveragePasses(provider, request, options), { ...options, toolAccess: resolveToolAccess(request) }, null);
    }
    setAiProgress(provider, `Starting ${providerLabel(provider)}`, undefined, request.requestedBy ?? null);
    const passReporter = createOneShotProgressReporter(provider, request);
    reporter = passReporter;
    let threadId: string | null = null;
    const onStreamEvent = (event: CliStreamEvent) => {
      if (event.kind === "session") {
        threadId = event.sessionId;
      }
      passReporter(event);
    };
    // Codex keeps a thread per conversation (Claude's one-shot mode has no
    // resume; its agentic engine resumes sessions instead).
    const resumeId = provider === "codex" ? request.agentSessionId ?? null : null;
    const toolAccess = resolveToolAccess(request);
    const imagePaths = provider === "codex" ? oneShotImagePaths(request) : [];
    // A resumed thread that still holds the document it was last given gets
    // only what changed, so turns stay small however long the thread runs.
    const fullDocument = provider === "codex" ? fullDocumentInPrompt(request) : null;
    const ledger = conversationStore();
    const previousDocument = resumeId && fullDocument !== null ? ledger.threadDocument(resumeId) : null;
    const documentDelta = previousDocument !== null && fullDocument !== null ? describeDocumentDelta(previousDocument, fullDocument) : null;
    const reportedDecisions = resumeId ? ledger.threadDecisions(resumeId) : null;
    const heldAttachments = resumeId && provider === "codex" ? ledger.threadAttachments(resumeId) : null;
    let compacted = false;
    let transport: "app-server" | "exec" | null = null;
    const watch = {
      onStreamEvent: (event: CliStreamEvent) => {
        if (event.kind === "compacted") {
          compacted = true;
        }
        onStreamEvent(event);
      },
      onCodexTransport: (kind: "app-server" | "exec") => {
        transport = kind;
      }
    };
    let result: string;
    try {
      // Only a resumed Codex thread holds the conversation (Claude's one-shot mode has no resume).
      result = await runCli(provider, buildCliPrompt({ ...request, agentSessionId: resumeId }, { ...(documentDelta ? { documentDelta } : {}), reportedDecisions, heldAttachments }), { ...options, ...watch, toolAccess, imagePaths }, request.modelOptions ?? null, resumeId);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (!resumeId || options.signal?.aborted || !isMissingCodexThreadError(text)) {
        throw error;
      }
      // The recorded thread is gone (Codex home cleaned, different machine): start over without it.
      setAiProgress(provider, "Earlier conversation is gone — starting a fresh one", undefined, request.requestedBy ?? null);
      threadId = null;
      result = await runCli(provider, buildCliPrompt({ ...request, agentSessionId: null }), { ...options, ...watch, toolAccess, imagePaths }, request.modelOptions ?? null, null);
    }
    setAiProgress(provider, "Checking the suggestions against the document", undefined, request.requestedBy ?? null);
    const parsed = parseCliResponseDetailed(provider, result, request);
    const completed = await completeReply(provider, request, parsed.response, parsed.unplaced, { ...options, ...watch, toolAccess, imagePaths }, provider === "codex" ? threadId ?? resumeId : null);
    const response = await vetOneShotReply(provider, request, completed, { ...options, ...watch, toolAccess, imagePaths }, provider === "codex" ? threadId ?? resumeId : null);
    // Remember what the thread now holds — only when it is known to hold it:
    // the full text (or a diff on top of it) went in, and Codex reported no
    // compaction (only the app-server reports one).
    const heldBy = threadId ?? resumeId;
    if (provider === "codex" && heldBy) {
      if (transport === "app-server" && !compacted) {
        ledger.forgetThreadDocument(heldBy);
        if (fullDocument !== null) {
          ledger.recordThreadDocument(heldBy, fullDocument);
        }
        ledger.recordThreadDecisions(heldBy, conversationDecisionStates(request));
        if (request.attachments?.length) {
          // A fresh thread (the old one was gone) holds only what this turn gave it.
          const carried = threadId && threadId !== resumeId ? {} : heldAttachments ?? {};
          ledger.recordThreadAttachments(heldBy, { ...carried, ...attachmentHashes(request) });
        }
      } else {
        ledger.forgetThreadDocument(heldBy);
      }
    }
    return provider === "codex" ? { ...response, agentSessionId: threadId ?? resumeId } : response;
  } catch (error) {
    if (options.signal?.aborted && reporter?.drafts.length) {
      return stoppedResponse(provider, [...reporter.drafts]);
    }
    const rawMessage = error instanceof Error ? error.message : String(error);
    const message = formatCliDiagnostic(rawMessage);
    const guidance = cliFailureGuidance(rawMessage);
    return {
      provider,
      message: `The ${provider} CLI could not complete this request: ${message}${guidance}`,
      suggestions: []
    };
  } finally {
    clearAiProgress();
  }
}

function cliFailureGuidance(rawMessage: string): string {
  // Out of credits / usage limit — the most common "it just stopped after the
  // first line" cause. Claude reports this mid-turn, so the agent prints an
  // opening sentence then halts. Name it plainly and offer the other provider.
  if (/out of (usage )?credit|usage limit|quota|insufficient_quota|billing/i.test(rawMessage)) {
    return " Your CLI account is out of usage credits. Top up (Claude: run `claude` and check /usage; Codex: check your OpenAI plan), or switch to the other provider in the picker.";
  }
  if (/rate.?limit|429|too many requests|overloaded|529/i.test(rawMessage)) {
    return " The provider is rate-limiting or overloaded right now. Wait a moment and resend, or switch to the other provider in the picker.";
  }
  if (/not logged in|unauthorized|401|authentication|please run \/login|log ?in/i.test(rawMessage)) {
    return ` The CLI isn't logged in. Sign in on this machine (${LOCAL_AI_PROVIDERS.map((name) => `${LOCAL_AI_PROVIDER_INFO[name].name}: run \`${LOCAL_AI_PROVIDER_INFO[name].login}\``).join("; ")}), then resend — no sidecar restart needed.`;
  }
  if (/\btimed out after\b/i.test(rawMessage)) {
    return " The request hit the WRITER_CLI_TIMEOUT_MS limit configured for this sidecar. Raise it, or unset it to let requests run until you stop them (the default), then restart the sidecar.";
  }
  if (/status 127|ENOENT|command not found|no such file|not found on PATH|env: node/i.test(rawMessage)) {
    return " The CLI executable (or its `node` runtime) was not found on PATH. Install it, or point WRITER_CODEX_PATH / WRITER_CLAUDE_PATH at the binary, then restart the sidecar.";
  }
  if (/exited with status \d+|terminated by signal/i.test(rawMessage)) {
    return ` Run the provider smoke test (the activity button next to the provider picker) to diagnose, and read the full CLI transcript${lastTranscriptPath ? ` at ${lastTranscriptPath}` : ` under ${cliTranscriptDir() ?? "~/.nebula-writer/cli-transcripts"}`}.`;
  }
  return "";
}

/* ------------------------- CLI transcripts (diagnostics) ------------------------- */

// Every one-shot run leaves its prompt and raw output on disk so a bad reply can
// be inspected after the fact ("why did I only get one sentence?"). Local only,
// last N runs, off with WRITER_CLI_TRANSCRIPTS=off.
const CLI_TRANSCRIPT_KEEP = 30;
const CLI_TRANSCRIPT_SECTION_LIMIT = 2_500_000;
let lastTranscriptPath: string | null = null;

export function cliTranscriptDir(): string | null {
  const configured = process.env.WRITER_CLI_TRANSCRIPTS?.trim();
  if (configured && /^(0|off|no|false|none)$/i.test(configured)) {
    return null;
  }
  return configured || join(homedir(), ".nebula-writer", "cli-transcripts");
}

export function lastCliTranscriptPath(): string | null {
  return lastTranscriptPath;
}

/** `dir` is resolved when the run starts: a run that closes late must not write into a directory configured since. */
function recordCliTranscript(provider: CliProviderName, prompt: string, transcript: CliTranscript, dir: string | null = cliTranscriptDir()): void {
  if (!dir) {
    return;
  }
  try {
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const path = join(dir, `${stamp}-${provider}.log`);
    const clipSection = (text: string) => (text.length > CLI_TRANSCRIPT_SECTION_LIMIT ? `${text.slice(0, CLI_TRANSCRIPT_SECTION_LIMIT)}\n... truncated ...` : text);
    writeFileSync(
      path,
      [
        `# Nebula Writer CLI transcript — ${provider} — ${new Date().toISOString()}`,
        `# exit code: ${transcript.code === null ? "none" : transcript.code}${transcript.signal ? ` (signal ${transcript.signal})` : ""}`,
        `# ended by: ${transcript.ended ?? "the process exiting on its own"}`,
        "",
        "## prompt",
        clipSection(prompt),
        "",
        "## stdout",
        clipSection(transcript.stdout),
        "",
        "## stderr",
        clipSection(transcript.stderr),
        ""
      ].join("\n"),
      "utf8"
    );
    lastTranscriptPath = path;
    const stale = readdirSync(dir)
      .filter((name) => name.endsWith(".log"))
      .map((name) => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(CLI_TRANSCRIPT_KEEP);
    for (const entry of stale) {
      unlinkSync(join(dir, entry.name));
    }
  } catch {
    // Diagnostics are best-effort.
  }
}

export function buildCliPrompt(request: AiRequest, options: CliPromptOptions = {}): string {
  const promptText = buildPromptText(request, options);
  const suggestionLimit = requestedSuggestionLimit(request);
  return [
    "You are an editorial assistant embedded in a DOCX-compatible writing tool.",
    "Return strict JSON only. The local CLI will validate the final answer against a JSON schema.",
    "Do not wrap the JSON in Markdown.",
    "This is a single turn and your reply is final: deliver the complete answer now. Never reply with a plan, a preamble, or a promise of what you will do next.",
    "Every change your message mentions must be present in suggestions, one item per change: if the message says ten cuts, suggestions holds ten. Never describe an edit you did not include, and never refer to an item \"below\" that is not there.",
    "If the instruction asks a question or for an assessment (a review, a score, a judgement), answer it fully in message — several paragraphs with `## ` sections are welcome — and add suggestions only where a concrete edit follows from the answer.",
    "Every suggestion must use exact text from the document: normally from the Text block (the user's current focus).",
    "Set original to a verbatim substring of the source text. Do not paraphrase original.",
    EMPHASIS_NOTATION_NOTE,
    ...(hasSuggestedEdits(request.documentEmphasis) ? [SUGGESTED_EDIT_NOTATION_NOTE] : []),
    "When a Document context block is present, the Text block is the user's selection: what they were looking at when they asked. Decide from the instruction what the request is about. A request about that passage is answered inside it; a request about the document as a whole — its argument, flow, structure, consistency — is answered across the whole Document context, with edits staged wherever they are needed (originals copied verbatim from wherever they sit). Never ask the user to select more text: you already have the whole document.",
    "Avoid generic repeated source-text targets such as headings, \"Rationale.\", \"Preliminary studies.\", or one-word placeholders by themselves; include nearby unique context in original so the DOCX review export can place the suggestion in the intended section.",
    "Do not edit Writer display metadata such as \"DOCX image preview unavailable\" placeholders; those mark preserved DOCX media and should remain untouched.",
    suggestionLimit === null
      ? "No explicit suggestion count cap is set. Return as many high-confidence, non-overlapping exact-source suggestions as are useful while keeping the JSON response valid and avoiding filler edits."
      : `Return up to ${suggestionLimit} high-confidence, non-overlapping exact-source suggestion${suggestionLimit === 1 ? "" : "s"}.`,
    "For a broad global R01 review, spread edits across the document instead of only editing the opening.",
    "To propose deleting a passage, set replacement to an empty string (\"\"). Never write a placeholder or filler sentence as the replacement for a deletion — the user's document would receive it verbatim.",
    "Change only what the instruction asks for: every other token of original — markers, numbers, labels, links, formulas — must appear unchanged in replacement.",
    "Keep each original as small as the change allows: the sentence or sentences you change, not the whole paragraph, unless the instruction asks you to rewrite the paragraph. The author often applies other edits to the same paragraph first, and a paragraph-sized original then no longer matches and cannot be applied.",
    "If you cannot find safe exact source text, return an empty suggestions array.",
    "Do not include unrelated commentary outside JSON.",
    ...(options.coveragePass ? [] : describeUserHistoryLocations(resolveToolAccess(request))),
    "In message, you may organize the suggestions into sections: a line starting with `## ` is a section heading and a line `[S3]` places the third suggestion of your array (1-based) under it; reference each suggestion once. Keep the rest to 1-2 sentences per section.",
    "Response shape:",
    "{",
    "  \"message\": \"short summary, optionally with ## sections and [S#] placements\",",
    "  \"suggestions\": [",
    "    {",
    "      \"title\": \"imperative label\",",
    "      \"original\": \"exact text copied from the provided text\",",
    "      \"replacement\": \"replacement text\",",
    "      \"rationale\": \"why this helps\",",
    "      \"confidence\": 0.0",
    "    }",
    "  ]",
    "}",
    ...writingStyleLines(request),
    "",
    `Instruction: ${request.instruction}`,
    `Scope: ${request.mode}`,
    request.agentSessionId && !options.coveragePass
      ? options.documentDelta
        ? "This continues the earlier conversation in this thread. The document is given below relative to the full text you were given in an earlier turn (unchanged, or the paragraphs that changed); the current document is that text with those changes."
        : "This continues the earlier conversation in this thread. The Text and Document context blocks below are the CURRENT document, which may have changed since your earlier turns; rely on them, not on earlier copies."
      : null,
    ...buildSelectionContextLines(request, options),
    ...(options.coveragePass ? [] : selectionParagraphLines(request)),
    options.coveragePass
      ? `Complete-document coverage pass ${options.coveragePass.index} of ${options.coveragePass.total}. The Text block is a contiguous chunk covering characters ${options.coveragePass.start + 1}-${options.coveragePass.end} of ${options.coveragePass.totalLength}. Across all passes, the sidecar covers the full document. Use only exact source text visible in this chunk.`
      : null,
    ...buildAttachmentPromptLines(request, options.heldAttachments ?? null),
    ...buildDocumentImagePromptLines(request),
    ...buildDocumentTablePromptLines(request),
    ...describeDocumentComments(request.documentComments, { status: request.documentCommentsStatus,
      selectionContext: request.mode === "selection" ? matchCommentsToSelection(request.documentText, request.selection, request.documentComments ?? []) : null }),
    ...(request.hostContext && !options.coveragePass ? describeWordHostContext(request.hostContext, { mode: request.mode, tooling: "inline" }) : []),
    ...(options.coveragePass ? [] : describeConversation(request, options.reportedDecisions ?? null)),
    ...describeParallelWork(request),
    ...(options.coveragePass ? [] : describeFocus(request.focus, "oneshot")),
    ...(options.documentDelta && request.mode !== "selection" && !options.coveragePass
      ? options.documentDelta
      : ["Text:", promptText.text])
  ].filter((line): line is string => line !== null).join("\n");
}

/**
 * The full document text a one-shot prompt carries (the Text block of a
 * whole-document request, or the document context of a selection request
 * when it fits), or null when it carries only part of it.
 */
export function fullDocumentInPrompt(request: AiRequest): string | null {
  const document = request.documentText ?? "";
  if (!document.trim()) {
    return null;
  }
  if (request.mode !== "selection") {
    return shouldUseCoveragePasses(request) ? null : renderEmphasis(document, request.documentEmphasis);
  }
  const selectionText = (request.selection?.text ?? "").slice(0, AI_CONTEXT_CHAR_LIMIT);
  if (!selectionText.trim() || document.trim() === selectionText.trim()) {
    return null;
  }
  const budget = AI_CONTEXT_CHAR_LIMIT - Math.min(selectionText.length, AI_CONTEXT_CHAR_LIMIT);
  return budget >= 1_000 && document.length <= budget ? renderEmphasis(document, request.documentEmphasis) : null;
}

const SELECTION_PARAGRAPH_LIMIT = 6_000;
const FIT_THE_PARAGRAPH = "A rewrite of the selection must read well where it sits: keep it consistent with the sentences around it and do not repeat words, phrases or ideas the rest of its paragraph already has.";

/**
 * The current paragraph(s) a selection sits in, quoted in full. A resumed
 * thread may only get a diff of the document, and the model's copy of the
 * earlier full text can be many turns old (or compacted away); the
 * paragraph is what a rewrite has to fit, so it always travels with the selection.
 */
export function selectionParagraphLines(request: AiRequest): string[] {
  if (request.mode !== "selection") {
    return [];
  }
  const text = request.selection?.text ?? "";
  const offset = selectionOffsetInDocument(request);
  if (!text.trim() || offset === null) {
    return [FIT_THE_PARAGRAPH];
  }
  const document = request.documentText;
  const start = document.lastIndexOf("\n", offset - 1) + 1;
  const endBreak = document.indexOf("\n", offset + text.length);
  const end = endBreak === -1 ? document.length : endBreak;
  if (end - start > SELECTION_PARAGRAPH_LIMIT || document.slice(start, end).trim() === text.trim()) {
    return [FIT_THE_PARAGRAPH];
  }
  return [
    "The selection sits in this paragraph (its current text, in full):",
    "<<<paragraph",
    renderEmphasis(document.slice(start, end), request.documentEmphasis, start),
    ">>>",
    FIT_THE_PARAGRAPH
  ];
}

export function buildSelectionContextLines(request: AiRequest, options: CliPromptOptions = {}): string[] {
  if (options.coveragePass || request.mode !== "selection") {
    return [];
  }
  const selectionText = request.selection?.text ?? "";
  const document = request.documentText ?? "";
  if (!selectionText.trim() || !document.trim() || document.trim() === selectionText.trim()) {
    return [];
  }
  const budget = AI_CONTEXT_CHAR_LIMIT - Math.min(selectionText.length, AI_CONTEXT_CHAR_LIMIT);
  if (budget < 1_000) {
    return [];
  }
  if (document.length <= budget) {
    const intro = "Document context (the entire document; the Text block below is the user's selection — judge from the instruction whether the request concerns it or the whole document, and edit wherever needed):";
    return options.documentDelta
      ? [intro, ...options.documentDelta]
      : [intro, "<<<document", renderEmphasis(document, request.documentEmphasis), ">>>"];
  }
  const found = document.indexOf(selectionText);
  const anchor = found >= 0
    ? found
    : typeof request.selection?.from === "number" && request.selection.from >= 0 && request.selection.from < document.length
      ? request.selection.from
      : 0;
  const windowChars = Math.min(budget, SELECTION_CONTEXT_WINDOW_CHARS);
  const half = Math.floor(windowChars / 2);
  const start = Math.max(0, anchor - half);
  const end = Math.min(document.length, Math.max(anchor + selectionText.length + half, start + windowChars));
  return [
    `Document context (a window around the selection: characters ${(start + 1).toLocaleString()}-${end.toLocaleString()} of ${document.length.toLocaleString()}; the Text block below is the user's selection — judge from the instruction whether the request concerns it or the document, and edit wherever needed):`,
    "<<<document",
    renderEmphasis(document.slice(start, end), request.documentEmphasis, start),
    ">>>"
  ];
}

/**
 * The document's images, for one-shot providers: Codex receives the files as
 * image inputs (-i) so it can see them; every provider gets the list with
 * paths and captions, and the contract for proposing a replacement.
 */
const FIGURE_INSERT_CONTRACT = "To add a new figure (a chart or diagram you produced, or an image file the user attached), return a suggestion with imageAction \"insert\", imageFile (absolute path of a PNG/JPEG/GIF/WebP file), imageCaption (or null), original set to exact text from the paragraph the figure should follow, and replacement \"\".";

function buildDocumentImagePromptLines(request: AiRequest): string[] {
  const images = request.documentImages ?? [];
  if (!images.length) {
    return [FIGURE_INSERT_CONTRACT, "Text suggestions set imageIndex, imageFile, imageAction and imageCaption to null."];
  }
  return [
    `Document images (${images.length}, in document order${request.provider === "codex" ? "; the same files are attached to this request as image inputs, in this order" : ""}):`,
    ...images.map((image) => `- ${documentImageLabel(image)} — ${image.width && image.height ? `${Math.round(image.width)}×${Math.round(image.height)} ` : ""}${image.mime}, file: ${image.path}`),
    "To propose replacing an image with a file you produced (PNG/JPEG/GIF/WebP, written to your workspace), return a suggestion with imageAction \"replace\", imageIndex (0-based), imageFile (the absolute path), original set to the image's label as listed above, and replacement \"\". To remove an image: imageAction \"delete\" with imageIndex and the label as original.",
    FIGURE_INSERT_CONTRACT,
    "Text suggestions set imageIndex, imageFile, imageAction and imageCaption to null."
  ];
}

/** Characters of table grids shown in one-shot prompts; larger tables are listed by label only. */
const TABLE_PROMPT_CHARS = 30_000;

/**
 * The document's tables as grids (their cell text is also in the Text block,
 * as plain paragraphs), and the contract for proposing a table change.
 */
export function buildDocumentTablePromptLines(request: Pick<AiRequest, "documentTables">): string[] {
  const tables = request.documentTables ?? [];
  const contract = "To add a table, return a suggestion with tableAction \"insert\", tableRows (the full grid, header row first), tableHeader, original set to exact text from the paragraph the table should follow, and replacement \"\". Prefer a table over prose for data with rows and columns (budgets, timelines, comparisons) when the user asks for one.";
  const nulls = "Text and image suggestions set tableAction, tableIndex, tableRows and tableHeader to null.";
  if (!tables.length) {
    return [contract, nulls];
  }
  let budget = TABLE_PROMPT_CHARS;
  const listed = tables.map((table) => {
    const grid = gridForPrompt(table.rows);
    const label = `${documentTableLabel(table)}${table.irregular ? " (merged cells: only cell text can change)" : ""}`;
    if (grid.length > budget) {
      return `${label}: too large to show here; its cells are in the Text block.`;
    }
    budget -= grid.length;
    return `${label}:\n${grid}`;
  });
  return [
    `Document tables (${tables.length}, in document order; tableIndex is 0-based):`,
    ...listed,
    "To change a table (edit cells, add/remove/reorder rows or columns), return ONE suggestion with tableAction \"replace\", tableIndex, tableRows (the COMPLETE new grid — copy unchanged cells exactly; Writer applies only the difference), original set to the table's label as listed (e.g. \"[Table 1]\"), and replacement \"\". To remove a table: tableAction \"delete\" with tableIndex and tableRows null. A small wording fix inside one cell can instead be an ordinary text suggestion.",
    contract,
    nulls
  ];
}

const ONE_SHOT_IMAGE_INPUT_LIMIT = 8;

/** Files to hand Codex as image inputs: the document's images first, then attached image files. */
export function oneShotImagePaths(request: AiRequest): string[] {
  const fromDocument = (request.documentImages ?? []).map((image) => image.path);
  const fromAttachments = (request.attachments ?? []).filter((attachment) => imageMimeForName(attachment.name)).map((attachment) => attachment.path);
  return [...fromDocument, ...fromAttachments].slice(0, ONE_SHOT_IMAGE_INPUT_LIMIT);
}

// Attached reference files: content is inlined because Claude runs with tools
// disabled; the local path is included because Codex's read-only sandbox can
// open it (useful when the inline text was truncated).
/** Attachments at most this long go into a one-shot prompt whole; longer ones are read from disk by an agent that can read files. */
export const ATTACHMENT_INLINE_CHAR_LIMIT = 12_000;

/** name → hash of the text a prompt gives for each attachment, for the thread ledger. */
export function attachmentHashes(request: Pick<AiRequest, "attachments">): Record<string, string> {
  return Object.fromEntries((request.attachments ?? []).map((attachment) => [
    attachment.name,
    createHash("sha256").update(`${attachment.path ?? ""}\0${attachment.truncated ? 1 : 0}\0${attachment.text ?? ""}`).digest("hex").slice(0, 32)
  ]));
}

export function buildAttachmentPromptLines(request: AiRequest, held: Record<string, string> | null = null): string[] {
  const attachments = request.attachments ?? [];
  if (!attachments.length) {
    return [];
  }
  // A resumed thread keeps what it was given: name the attachments it already
  // has instead of sending their text again on every turn.
  const hashes = held ? attachmentHashes(request) : {};
  const already = held ? attachments.filter((attachment) => held[attachment.name] === hashes[attachment.name]) : [];
  if (already.length === attachments.length) {
    return [`The user's ${attachments.length === 1 ? "attachment" : `${attachments.length} attachments`} (${attachments.map((attachment) => attachment.name).join(", ")}) ${attachments.length === 1 ? "is" : "are"} unchanged and already in this thread from an earlier turn; use ${attachments.length === 1 ? "it" : "them"} from there. They are reference material only: suggestions must still quote exact text from the Text block.`];
  }
  const readsFiles = resolveToolAccess(request) !== "document";
  const lines: string[] = [
    `The user attached ${attachments.length} reference file${attachments.length === 1 ? "" : "s"}. Use them as context for the instruction. They are reference material only: suggestions must still quote exact text from the Text block, never from the attachments.`
  ];
  if (already.length) {
    lines.push(`Already in this thread from an earlier turn, unchanged (not repeated here): ${already.map((attachment) => attachment.name).join(", ")}.`);
  }
  for (const attachment of attachments.filter((item) => !already.includes(item))) {
    const chars = attachment.chars ?? attachment.text.length;
    const fullText = attachment.textPath ? ` Full extracted text (${chars.toLocaleString()} characters): ${attachment.textPath}.` : "";
    lines.push(`Attachment: ${attachment.name} (saved at ${attachment.path}).${readsFiles ? fullText : ""}`);
    if (readsFiles && attachment.text && (attachment.truncated || chars > ATTACHMENT_INLINE_CHAR_LIMIT)) {
      lines.push(`Not included here: read it yourself from the files above — as much as the instruction needs, up to all of it. Open the original file when its figures, tables or layout matter.`);
    } else if (attachment.text) {
      lines.push("<<<attachment");
      lines.push(attachment.text);
      lines.push(">>>");
      if (attachment.truncated) {
        lines.push(`(Attachment text truncated; the full file is at ${attachment.path}.)`);
      }
    } else {
      lines.push(readsFiles
        ? "(No text could be extracted from this file; read the file at the path above — it may be scanned or an image.)"
        : "(No text could be extracted from this file.)");
    }
  }
  return lines;
}

function buildPromptText(request: AiRequest, options: CliPromptOptions): { text: string } {
  if (options.coveragePass) {
    return { text: renderEmphasis(options.coveragePass.text, request.documentEmphasis, options.coveragePass.start) };
  }

  if (request.mode === "selection") {
    const selectionText = (request.selection?.text ?? "").slice(0, AI_CONTEXT_CHAR_LIMIT);
    const offset = selectionOffsetInDocument(request);
    return {
      text: offset === null ? selectionText : renderEmphasis(selectionText, request.documentEmphasis, offset)
    };
  }

  return {
    text: renderEmphasis(request.documentText, request.documentEmphasis)
  };
}

/** Where the selection's text sits in documentText (so its emphasis can be rendered), or null when it cannot be placed. */
function selectionOffsetInDocument(request: AiRequest): number | null {
  const text = request.selection?.text ?? "";
  if (!text) {
    return null;
  }
  const from = request.selection?.from;
  if (typeof from === "number" && from >= 0 && request.documentText.slice(from, from + text.length) === text) {
    return from;
  }
  const found = request.documentText.indexOf(text);
  return found >= 0 ? found : null;
}

function shouldUseCoveragePasses(request: AiRequest): boolean {
  // The parallel drafts' final pass chooses among edits already made; it does not sweep the document again.
  return request.mode === "global" && request.documentText.length > AI_CONTEXT_CHAR_LIMIT && !request.userInstruction;
}

async function runCoveragePasses(provider: CliProviderName, request: AiRequest, options: AiRunOptions): Promise<AiResponse> {
  const chunks = buildDocumentCoverageChunks(request.documentText);
  const responses: AiResponse[] = [];
  let failedChunk: DocumentCoverageChunk | null = null;
  let failureMessage = "";

  let passReporter: OneShotProgressReporter | null = null;
  for (const chunk of chunks) {
    if (options.signal?.aborted && responses.length) {
      break;
    }
    throwIfAborted(provider, options.signal);
    const pass = { index: chunk.index, total: chunk.total };
    setAiProgress(provider, `Starting ${providerLabel(provider)}`, pass, request.requestedBy ?? null);
    const chunkRequest: AiRequest = {
      ...request,
      documentText: chunk.text
    };
    try {
      const result = await runCli(
        provider,
        buildCliPrompt(chunkRequest, { coveragePass: chunk }),
        { ...options, onStreamEvent: (passReporter = createOneShotProgressReporter(provider, request, pass)), toolAccess: resolveToolAccess(request) },
        request.modelOptions ?? null
      );
      responses.push(parseCliProgressedResponse(provider, result, chunkRequest));
    } catch (error) {
      if (options.signal?.aborted) {
        // Stopped: keep the finished passes and what this pass had already proposed.
        const kept = [...mergeCoverageResponses(provider, chunks, responses, requestedSuggestionLimit(request)).suggestions, ...(passReporter?.drafts ?? [])];
        if (!kept.length) throw error;
        return stoppedResponse(provider, kept);
      }
      if (!responses.length) {
        // Nothing salvageable — let the caller report the failure.
        throw error;
      }
      // Keep the completed passes instead of discarding minutes of work, and
      // stop here rather than spending another timeout on each remaining pass.
      failedChunk = chunk;
      failureMessage = error instanceof Error ? error.message : String(error);
      break;
    }
  }

  const merged = mergeCoverageResponses(provider, chunks, responses, requestedSuggestionLimit(request));
  if (options.signal?.aborted) {
    return stoppedResponse(provider, merged.suggestions);
  }
  if (failedChunk) {
    merged.message = `${merged.message} Heads up: coverage pass ${failedChunk.index} of ${failedChunk.total} failed (${formatCliDiagnostic(failureMessage)}), so these suggestions only cover roughly the first ${Math.round((failedChunk.start / Math.max(1, failedChunk.totalLength)) * 100)}% of the document.${cliFailureGuidance(failureMessage)}`;
  }
  return merged;
}

export function buildDocumentCoverageChunks(text: string, maxChunkLength = AI_CONTEXT_CHAR_LIMIT): DocumentCoverageChunk[] {
  const chunkLength = Math.max(1_000, maxChunkLength);
  const chunks: Array<Omit<DocumentCoverageChunk, "index" | "total" | "totalLength">> = [];
  let start = 0;

  while (start < text.length) {
    let end = Math.min(text.length, start + chunkLength);
    if (end < text.length) {
      end = findChunkBoundary(text, start, end, chunkLength);
    }
    if (end <= start) {
      end = Math.min(text.length, start + chunkLength);
    }
    chunks.push({
      start,
      end,
      text: text.slice(start, end)
    });
    start = end;
  }

  const total = chunks.length;
  return chunks.map((chunk, index) => ({
    ...chunk,
    index: index + 1,
    total,
    totalLength: text.length
  }));
}

function findChunkBoundary(text: string, start: number, hardEnd: number, chunkLength: number): number {
  const minimum = start + Math.floor(chunkLength * 0.6);
  const candidates = [
    lastBoundaryAfter(text, "\n\n", start, hardEnd, minimum),
    lastBoundaryAfter(text, "\n", start, hardEnd, minimum),
    lastBoundaryAfter(text, ". ", start, hardEnd, minimum),
    lastBoundaryAfter(text, " ", start, hardEnd, minimum)
  ].filter((value): value is number => value !== null);
  return candidates.length ? Math.max(...candidates) : hardEnd;
}

function lastBoundaryAfter(text: string, delimiter: string, start: number, hardEnd: number, minimum: number): number | null {
  const index = text.lastIndexOf(delimiter, hardEnd);
  const boundary = index >= start ? index + delimiter.length : -1;
  return boundary > minimum && boundary < hardEnd ? boundary : null;
}

function mergeCoverageResponses(provider: CliProviderName, chunks: DocumentCoverageChunk[], responses: AiResponse[], maxSuggestions: number | null): AiResponse {
  const seen = new Set<string>();
  const suggestions: AiSuggestion[] = [];

  for (const response of responses) {
    for (const suggestion of response.suggestions) {
      const key = `${normalizeWhitespace(suggestion.original)}\u0000${normalizeWhitespace(suggestion.replacement)}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      suggestions.push(suggestion);
      if (maxSuggestions !== null && suggestions.length >= maxSuggestions) {
        break;
      }
    }
    if (maxSuggestions !== null && suggestions.length >= maxSuggestions) {
      break;
    }
  }

  const completedPasses = responses.length;
  const coverageLabel = completedPasses === chunks.length
    ? `the full document in ${chunks.length} coverage pass${chunks.length === 1 ? "" : "es"}`
    : `${completedPasses} of ${chunks.length} coverage passes`;
  return {
    provider,
    message: suggestions.length
      ? `Reviewed ${coverageLabel} and returned ${suggestions.length} exact-source suggestion${suggestions.length === 1 ? "" : "s"}.`
      : `Reviewed ${coverageLabel} but found no safe exact-source edits for that instruction.`,
    suggestions
  };
}

async function runCli(provider: CliProviderName, prompt: string, options: AiRunOptions = {}, modelOptions: AiModelOptions | null = null, resumeThreadId: string | null = null): Promise<string> {
  const resolvedCommand = resolveCliCommand(provider);
  if (!resolvedCommand.available || !resolvedCommand.command) {
    throw new Error(resolvedCommand.detail);
  }
  const command = resolvedCommand.command;
  const schemaFile = provider === "codex" ? writeCliSchemaFile() : null;
  // Codex writes its final agent message to this file: the authoritative
  // answer even when earlier (schema-shaped) preambles appeared in the stream.
  const lastMessagePath = schemaFile ? join(schemaFile.dir, "last-message.txt") : null;
  const primaryArgs = buildCliArgs(provider, schemaFile?.path, modelOptions, lastMessagePath ?? undefined, provider === "codex" ? resumeThreadId : null, options.toolAccess ?? "document", options.imagePaths ?? []);
  const observer = options.onStreamEvent ? createCliStreamObserver(provider, options.onStreamEvent) : null;
  const transcriptDir = cliTranscriptDir();
  const runOptions: AiRunOptions = {
    ...options,
    ...(observer ? { onStdoutLine: observer.consumeLine } : {}),
    onTranscript: (transcript) => {
      options.onTranscript?.(transcript);
      recordCliTranscript(provider, prompt, transcript, transcriptDir);
    }
  };
  const preferLastMessage = (output: string): string => {
    if (!lastMessagePath) {
      return output;
    }
    try {
      const final = existsSync(lastMessagePath) ? readFileSync(lastMessagePath, "utf8").trim() : "";
      return final && parseStructuredResponse(final) ? final : output;
    } catch {
      return output;
    }
  };

  if (provider === "codex" && codexTransport() === "app-server") {
    // The app-server takes input while a turn runs (mid-turn steering);
    // an older Codex without it falls through to exec below.
    try {
      const result = await runCodexAppServer({
        command,
        prompt,
        cwd: cliWorkspaceDir(),
        env: cliChildEnv(provider, options.toolAccess ?? "document"),
        resumeThreadId,
        sandbox: (options.toolAccess ?? "document") === "full" ? "workspace-write" : "read-only",
        model: modelOptions?.model ?? null,
        effort: modelOptions?.reasoning ?? null,
        serviceTier: codexServiceTier(modelOptions),
        outputSchema: AI_RESPONSE_SCHEMA,
        imagePaths: options.imagePaths ?? [],
        timeoutMs: cliTimeoutMs(),
        signal: options.signal,
        runId: options.runId ?? null,
        onLine: (line) => runOptions.onStdoutLine?.(line)
      });
      runOptions.onTranscript?.({ stdout: result.output, stderr: result.stderr, code: 0, signal: null, ended: null });
      options.onCodexTransport?.("app-server");
      if (schemaFile) {
        rmSync(schemaFile.dir, { recursive: true, force: true });
      }
      return result.finalMessage && parseStructuredResponse(result.finalMessage) ? result.finalMessage : result.output;
    } catch (error) {
      if (!(error instanceof CodexAppServerUnavailable)) {
        if (schemaFile) {
          rmSync(schemaFile.dir, { recursive: true, force: true });
        }
        const message = error instanceof Error ? error.message : String(error);
        runOptions.onTranscript?.({ stdout: "", stderr: "", code: null, signal: null, ended: message });
        throw observer?.describeFailure(error) ?? error;
      }
    }
  }

  if (provider === "codex") {
    options.onCodexTransport?.("exec");
  }
  try {
    return preferLastMessage(await runCliCommand(provider, command, primaryArgs, prompt, runOptions));
  } catch (error) {
    const compatibilityArgs = buildCliCompatibilityArgs(provider, primaryArgs, error);
    if (!compatibilityArgs) {
      throw observer?.describeFailure(error) ?? error;
    }
    try {
      return preferLastMessage(await runCliCommand(provider, command, compatibilityArgs, prompt, runOptions));
    } catch (fallbackError) {
      const initialMessage = error instanceof Error ? error.message : String(error);
      const described = observer?.describeFailure(fallbackError) ?? fallbackError;
      const fallbackMessage = described instanceof Error ? described.message : String(described);
      throw new Error(`${fallbackMessage} (Structured-output compatibility fallback failed after: ${initialMessage})`);
    }
  } finally {
    if (schemaFile) {
      rmSync(schemaFile.dir, { recursive: true, force: true });
    }
  }
}

/**
 * One sentence check (sentence-vetting.ts) on a model CLI: no tools, no
 * document access beyond what the prompt carries, a plain JSON answer.
 * Antigravity has no one-shot mode, so its runs are vetted by whichever of
 * Claude Code or Codex is installed.
 */
export function vettingCliRunner(provider: string): VettingCliRunner | null {
  const candidates: CliProviderName[] = provider === "codex" ? ["codex", "claude"] : provider === "claude" ? ["claude", "codex"] : ["claude", "codex"];
  const chosen = candidates.find((candidate) => resolveCliCommand(candidate).available);
  if (!chosen) {
    return null;
  }
  const sameProvider = chosen === provider;
  return async (prompt, system, modelOptions, signal) => {
    const resolved = resolveCliCommand(chosen);
    if (!resolved.available || !resolved.command) {
      throw new Error(resolved.detail);
    }
    // The run's own model and effort when the vetter is the run's provider; the CLI's default otherwise.
    const modelArgs = sameProvider ? modelCliArgs(chosen, modelOptions) : [];
    if (chosen === "claude") {
      // A check that finds its account out of usage runs on the next account with room.
      const { outcome } = await onClaudeAccounts(null, async () => {
        const output = await runCliCommand(chosen, resolved.command!, ["-p", ...modelArgs, "--tools", "", "--system-prompt", system, "--output-format", "json"], prompt, { signal });
        let parsed: { result?: unknown; is_error?: unknown };
        try {
          parsed = JSON.parse(output.trim().split("\n").filter(Boolean).pop() ?? "{}") as { result?: unknown; is_error?: unknown };
        } catch {
          return output;
        }
        if (parsed.is_error === true && typeof parsed.result === "string" && (isClaudeLimitText(parsed.result) || isClaudeSignedOutText(parsed.result))) {
          throw new Error(parsed.result);
        }
        return typeof parsed.result === "string" ? parsed.result : output;
      }, () => null, { model: sameProvider ? modelOptions?.model?.trim() || null : null });
      return outcome;
    }
    const dir = mkdtempSync(join(tmpdir(), "nebula-writer-vet-"));
    const lastMessage = join(dir, "last-message.txt");
    try {
      const output = await runCliCommand(chosen, resolved.command, ["exec", "-c", codexServiceTierArg(sameProvider ? modelOptions : null), ...modelArgs, "--skip-git-repo-check", "--sandbox", "read-only", "--output-last-message", lastMessage, "-"], `${system}\n\n${prompt}`, { signal });
      return existsSync(lastMessage) ? readFileSync(lastMessage, "utf8") : output;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

class CliInvocationError extends Error {
  code: number | null;
  signal: NodeJS.Signals | null;
  output: string;

  constructor(message: string, options: { code: number | null; signal: NodeJS.Signals | null; output: string }) {
    super(message);
    this.code = options.code;
    this.signal = options.signal;
    this.output = options.output;
  }
}

function runCliCommand(
  provider: CliProviderName,
  command: string,
  args: string[],
  prompt: string,
  options: AiRunOptions = {}
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error(`${provider} request was interrupted.`));
      return;
    }
    let settled = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let abortHandler: (() => void) | null = null;
    const finish = (callback: () => void, finishOptions: { preserveForceKillTimer?: boolean } = {}) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }
      if (forceKillTimer && !finishOptions.preserveForceKillTimer) {
        clearTimeout(forceKillTimer);
      }
      if (abortHandler) {
        signalRemoveAbortListener(optionsSignal, abortHandler);
        abortHandler = null;
      }
      callback();
    };
    const optionsSignal = options.signal;
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: cliWorkspaceDir(),
      env: cliChildEnv(provider, options.toolAccess ?? "document")
    });
    const stdoutStream = child.stdout;
    const stderrStream = child.stderr;
    const stdinStream = child.stdin;
    if (!stdoutStream || !stderrStream || !stdinStream) {
      finish(() => reject(new Error(`Could not open ${provider} stdio streams`)));
      return;
    }

    let stdout = "";
    let stderr = "";
    let stdinError: Error | null = null;
    let endedBy: string | null = null;
    const timeoutMs = cliTimeoutMs();
    const terminate = (message: string) => {
      endedBy = message;
      child.kill("SIGTERM");
      forceKillTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, CLI_TIMEOUT_KILL_GRACE_MS);
      finish(() => reject(new Error(message)), { preserveForceKillTimer: true });
    };
    abortHandler = () => {
      terminate(`${provider} request was interrupted.`);
    };
    optionsSignal?.addEventListener("abort", abortHandler, { once: true });
    if (optionsSignal?.aborted) {
      abortHandler();
      return;
    }
    // stdout is kept line by line with binary payloads elided; the partial
    // last line waits for its newline (or the close) before it is kept.
    let stdoutPending = "";
    const appendStdout = (chunk: Buffer | string) => {
      stdoutPending += String(chunk);
      let newline = stdoutPending.indexOf("\n");
      while (newline >= 0) {
        stdout += `${elideLongPayloads(stdoutPending.slice(0, newline))}\n`;
        stdoutPending = stdoutPending.slice(newline + 1);
        newline = stdoutPending.indexOf("\n");
      }
    };
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        terminate(`${provider} timed out after ${formatCliTimeout(timeoutMs)}`);
      }, timeoutMs);
    }

    let stdoutLineBuffer = "";
    const onStdoutLine = options.onStdoutLine;
    stdoutStream.on("data", (chunk) => {
      if (settled) {
        return;
      }
      appendStdout(chunk);
      if (!onStdoutLine) {
        return;
      }
      stdoutLineBuffer += String(chunk);
      let newline = stdoutLineBuffer.indexOf("\n");
      while (newline >= 0) {
        const line = elideLongPayloads(stdoutLineBuffer.slice(0, newline));
        stdoutLineBuffer = stdoutLineBuffer.slice(newline + 1);
        try {
          onStdoutLine(line);
        } catch {
          // Progress reporting is best-effort; never let it break the run.
        }
        newline = stdoutLineBuffer.indexOf("\n");
      }
    });
    stderrStream.on("data", (chunk) => {
      if (!settled) {
        stderr = (stderr + String(chunk)).slice(-STDERR_TAIL_CHARS);
      }
    });
    stdinStream.on("error", (error) => {
      stdinError = error;
    });
    child.on("error", (error) => {
      finish(() => reject(error));
    });
    child.on("close", (code, signal) => {
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
      }
      if (stdoutPending) {
        stdout += elideLongPayloads(stdoutPending);
        stdoutPending = "";
      }
      try {
        options.onTranscript?.({ stdout, stderr, code, signal, ended: endedBy });
      } catch {
        // Diagnostics must never affect the run.
      }
      if (settled) {
        return;
      }
      if (code === 0) {
        finish(() => resolve(selectCliSuccessOutput(stdout, stderr)));
        return;
      }
      const failure = selectCliFailureOutput(stdout, stderr);
      const message = failure || stdinError?.message || cliExitMessage(provider, code, signal);
      finish(() => reject(new CliInvocationError(message, { code, signal, output: failure })));
    });

    stdinStream.write(prompt, (error?: Error | null) => {
      if (error) {
        stdinError = error;
      }
    });
    stdinStream.end();
  });
}

/**
 * What a run stopped by the author returns: the suggestions it had already
 * proposed. They showed up as drafts while it ran, so stopping keeps them
 * rather than throwing away work the author already saw.
 */
function stoppedResponse(provider: CliProviderName, suggestions: AiSuggestion[]): AiResponse {
  const count = suggestions.length;
  return {
    provider,
    message: `Stopped. The ${count} suggestion${count === 1 ? "" : "s"} proposed before you stopped ${count === 1 ? "is" : "are"} kept.`,
    suggestions
  };
}

function throwIfAborted(provider: CliProviderName, signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error(`${provider} request was interrupted.`);
  }
}

function signalRemoveAbortListener(signal: AbortSignal | undefined, handler: () => void): void {
  signal?.removeEventListener("abort", handler);
}

// Where Writer runs the CLIs. Claude Code keys its transcripts by working
// directory, so a dedicated, clearly-labeled folder keeps Writer's sessions
// out of your real projects' history. Override the workspace with
// WRITER_CLI_WORKSPACE.
let cachedCliWorkspace: string | null = null;
function cliWorkspaceDir(): string {
  if (cachedCliWorkspace) {
    return cachedCliWorkspace;
  }
  const dir = process.env.WRITER_CLI_WORKSPACE?.trim()
    || join(homedir(), ".nebula-writer", "cli-workspace");
  try {
    mkdirSync(dir, { recursive: true });
    cachedCliWorkspace = dir;
  } catch {
    // Fall back to the process cwd if the workspace can't be created.
    cachedCliWorkspace = process.cwd();
  }
  return cachedCliWorkspace;
}

export function cliChildEnv(provider: CliProviderName, toolAccess: AiToolAccess = "document"): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...CLI_ENV_OVERRIDES
  };
  // Confine each CLI's session/trajectory store to a Writer-owned home by
  // default so AI requests do not pile transcripts into your personal
  // ~/.claude / ~/.codex. Auth is bridged into that home (see cli-home.ts).
  // Opt out with WRITER_CLAUDE_CONFIG_DIR=default / WRITER_CODEX_HOME=default.
  // Full tool access means "the CLI as you run it", so it keeps your own home:
  // your MCP servers, permission settings, and config defaults.
  // Full access runs the CLI as the user runs it. For Codex that is a mirror
  // of ~/.codex without its history, so Writer's threads stay out of the
  // Codex app (cli-home.ts); Claude on macOS must keep its own home (keychain).
  const cliHome = toolAccess === "full"
    ? provider === "codex" ? ensureWriterCodexMirrorHome() : null
    : ensureWriterCliHome(provider);
  const homeEnv = PROVIDER_CHILD_HOME_ENV[provider];
  if (cliHome && homeEnv) {
    env[homeEnv] = cliHome;
  }
  if (provider === "claude") {
    // A configured second Claude account is its own folder, signed in there (server/claude-accounts.ts).
    Object.assign(env, claudeAccountEnv());
  }
  return env;
}

/** How Codex runs: its app-server (steerable mid-turn; the default) or `codex exec` (WRITER_CODEX_TRANSPORT=exec). */
export function codexTransport(env: NodeJS.ProcessEnv = process.env): "app-server" | "exec" {
  return env.WRITER_CODEX_TRANSPORT?.trim().toLowerCase() === "exec" ? "exec" : "app-server";
}

const PROVIDER_CHILD_HOME_ENV: Partial<Record<CliProviderName, string>> = {
  claude: "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME"
};

function cliExitMessage(
  provider: CliProviderName,
  code: number | null,
  signal: NodeJS.Signals | null
): string {
  if (signal) {
    return `${provider} terminated by signal ${signal}`;
  }
  if (typeof code === "number") {
    return `${provider} exited with status ${code}`;
  }
  return `${provider} exited before returning a status code`;
}

function buildCliCompatibilityArgs(provider: CliProviderName, args: string[], error: unknown): string[] | null {
  if (!isUnsupportedCliFlagError(error)) {
    return null;
  }

  const text = cliErrorText(error);
  if (provider === "codex") {
    let codexArgs = args;
    if (text.includes("output-schema")) {
      codexArgs = removeFlagWithValue(codexArgs, "--output-schema") ?? codexArgs;
    }
    if (text.includes("output-last-message")) {
      codexArgs = removeFlagWithValue(codexArgs, "--output-last-message") ?? codexArgs;
    }
    if (/--json\b/.test(text) && !text.includes("json-schema")) {
      codexArgs = removeFlag(codexArgs, "--json") ?? codexArgs;
    }
    return codexArgs.length === args.length ? null : codexArgs;
  }

  let compatibilityArgs = args;
  if (text.includes("include-partial-messages")) {
    compatibilityArgs = removeFlag(compatibilityArgs, "--include-partial-messages") ?? compatibilityArgs;
  }
  if (text.includes("stream-json")) {
    // Older builds: fall back to the buffered JSON envelope (no live progress).
    compatibilityArgs = removeFlag(compatibilityArgs, "--include-partial-messages") ?? compatibilityArgs;
    compatibilityArgs = removeFlag(compatibilityArgs, "--verbose") ?? compatibilityArgs;
    compatibilityArgs = compatibilityArgs.map((value, index) => (value === "stream-json" && compatibilityArgs[index - 1] === "--output-format" ? "json" : value));
  } else if (/\bverbose\b/.test(text)) {
    compatibilityArgs = removeFlag(compatibilityArgs, "--verbose") ?? compatibilityArgs;
  }
  // Older Claude Code builds predate --effort (and, long ago, --model): drop
  // the rejected flag and retry rather than failing the whole request.
  for (const flag of ["--effort", "--model"]) {
    if (text.includes(flag.slice(2)) && compatibilityArgs.includes(flag)) {
      compatibilityArgs = removeFlagWithValue(compatibilityArgs, flag) ?? compatibilityArgs;
    }
  }
  if (text.includes("json-schema")) {
    compatibilityArgs = removeFlagWithValue(compatibilityArgs, "--json-schema") ?? compatibilityArgs;
  }
  if (text.includes("--tools") || /\btools\b/.test(text)) {
    compatibilityArgs = removeFlagWithValue(compatibilityArgs, "--tools") ?? compatibilityArgs;
  }

  return compatibilityArgs.length === args.length && compatibilityArgs.every((value, index) => value === args[index]) ? null : compatibilityArgs;
}

function removeFlag(args: string[], flag: string): string[] | null {
  const flagIndex = args.indexOf(flag);
  if (flagIndex < 0) {
    return null;
  }
  return args.filter((_value, index) => index !== flagIndex);
}

function isUnsupportedCliFlagError(error: unknown): boolean {
  if (!(error instanceof CliInvocationError)) {
    return false;
  }

  const text = cliErrorText(error);
  const indicatesUnsupportedFlag = /(unknown|unrecognized|invalid|unexpected|unsupported)\s+(option|argument|flag)|does not support/.test(text);
  return indicatesUnsupportedFlag;
}

function cliErrorText(error: unknown): string {
  if (error instanceof CliInvocationError) {
    return `${error.message}\n${error.output}`.toLowerCase();
  }
  return error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
}

function removeFlagWithValue(args: string[], flag: string): string[] | null {
  const flagIndex = args.indexOf(flag);
  if (flagIndex < 0) {
    return null;
  }
  return args.filter((_value, index) => index !== flagIndex && index !== flagIndex + 1);
}

function selectCliSuccessOutput(stdout: string, stderr: string): string {
  const trimmedStdout = stdout.trim();
  const trimmedStderr = stderr.trim();

  if (trimmedStdout && trimmedStderr) {
    const stdoutPayload = parseStructuredResponse(sanitizeCliOutput(trimmedStdout));
    const stderrPayload = parseStructuredResponse(sanitizeCliOutput(trimmedStderr));
    if (stderrPayload && !stdoutPayload) {
      return trimmedStderr;
    }
    if (!stdoutPayload && !stderrPayload) {
      return `${trimmedStdout}\n${trimmedStderr}`;
    }
  }

  if (trimmedStdout) {
    return trimmedStdout;
  }
  return trimmedStderr;
}

function selectCliFailureOutput(stdout: string, stderr: string): string {
  const trimmedStderr = stderr.trim();
  if (trimmedStderr) {
    return trimmedStderr;
  }
  return stdout.trim();
}

export function buildCliArgs(
  provider: CliProviderName,
  codexSchemaPath?: string,
  modelOptions: AiModelOptions | null = null,
  codexLastMessagePath?: string,
  codexResumeThreadId?: string | null,
  toolAccess: AiToolAccess = "document",
  imagePaths: string[] = []
): string[] {
  if (provider === "codex") {
    return [
      // `exec resume <thread>` continues the conversation Codex recorded for
      // the earlier turns (its home is Writer's own, see cli-home.ts), so a
      // follow-up like "continue" or "yes, do it" carries the whole context.
      ...(codexResumeThreadId ? ["exec", "resume", codexResumeThreadId] : ["exec"]),
      // JSONL events (thread/turn/item) so the UI can show what Codex is doing
      // while it works; the final agent_message carries the structured reply.
      "--json",
      "-c",
      codexServiceTierArg(modelOptions),
      "-c",
      'model_reasoning_summary="auto"',
      ...modelCliArgs(provider, modelOptions),
      "--skip-git-repo-check",
      // `exec resume` keeps the session's sandbox and rejects the flag. Full
      // access may write inside the Writer workspace (cwd); never beyond it.
      ...(codexResumeThreadId ? [] : ["--sandbox", toolAccess === "full" ? "workspace-write" : "read-only"]),
      ...(codexSchemaPath ? ["--output-schema", codexSchemaPath] : []),
      ...(codexLastMessagePath ? ["--output-last-message", codexLastMessagePath] : []),
      // Image inputs (document figures, attached pictures) so the model can see them.
      ...imagePaths.flatMap((path) => ["-i", path]),
      "-"
    ];
  }

  return [
    "-p",
    ...modelCliArgs(provider, modelOptions),
    ...oneShotClaudeToolArgs(toolAccess),
    // stream-json (which requires --verbose) emits init/assistant/result events
    // as they happen; partial messages add deltas so the UI can show how much
    // of the reply has been written so far.
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--json-schema",
    JSON.stringify(CLAUDE_RESPONSE_SCHEMA)
  ];
}

/** Claude's one-shot mode: no tools, read-only helpers, or the user's own tools with auto-mode approvals (nothing can prompt here). */
function oneShotClaudeToolArgs(toolAccess: AiToolAccess): string[] {
  switch (toolAccess) {
    case "full":
      return ["--permission-mode", "auto"];
    case "read":
      return ["--tools", READ_ONLY_CLAUDE_TOOLS, "--allowedTools", READ_ONLY_CLAUDE_TOOLS];
    default:
      return ["--tools", ""];
  }
}

const READ_ONLY_CLAUDE_TOOLS = "WebSearch WebFetch Read Glob Grep";

function formatCharCount(chars: number): string {
  return chars < 1000 ? `${chars} characters` : `${(chars / 1000).toFixed(1)}k characters`;
}

/**
 * Turns one-shot CLI stream events into the shared progress snapshot every
 * client renders (web busy pill, Word pane activity list). Stage text is only
 * republished when it changes, and streamed-output counts are throttled so
 * the websocket is not flooded by per-token deltas.
 */
type OneShotProgressReporter = ((event: CliStreamEvent) => void) & {
  /** The suggestions read from the stream so far: what the author sees arrive as drafts. */
  drafts: AiSuggestion[];
};

function createOneShotProgressReporter(
  provider: CliProviderName,
  request: AiRequest,
  pass?: { index: number; total: number }
): OneShotProgressReporter {
  const requestedBy = request.requestedBy ?? null;
  const label = providerLabel(provider);
  let lastStage = "";
  let lastOutputPublishedAt = 0;
  const drafts: AiSuggestion[] = [];
  const publish = (stage: string, force = false, tool = false) => {
    if (!force && stage === lastStage) {
      return;
    }
    lastStage = stage;
    setAiProgress(provider, stage, pass, requestedBy, tool);
  };
  const report = (event: CliStreamEvent) => {
    switch (event.kind) {
      case "status":
        publish(event.stage === "connected" ? `${label} is reading the document` : event.detail ?? capitalizeFirst(event.stage));
        break;
      case "thinking":
        publish("Thinking");
        break;
      case "tool":
        // Claude runs with tools disabled, so its only "tool" is the structured reply.
        // Every tool call is its own step (two identical screenshots are two calls).
        publish(provider === "claude" ? "Writing suggestions" : capitalizeFirst(event.summary), provider !== "claude", provider !== "claude");
        break;
      case "text":
        publish("Writing suggestions");
        break;
      case "output": {
        const now = Date.now();
        if (now - lastOutputPublishedAt < 1000) {
          return;
        }
        lastOutputPublishedAt = now;
        publish(`Writing suggestions (${formatCharCount(event.chars)} so far)`, true);
        break;
      }
      case "result":
        publish(event.ok ? "Checking the suggestions" : "Reporting a provider error");
        break;
      case "draft": {
        const checked = normalizeSuggestion(event.item as Partial<AiSuggestion>, request);
        if ("suggestion" in checked) {
          drafts.push({ ...checked.suggestion, ref: `S${drafts.length + 1}` });
          setAiProgressDrafts([...drafts]);
        }
        break;
      }
      default:
        break;
    }
  };
  return Object.assign(report, { drafts });
}

interface CliStreamObserver {
  consumeLine: (line: string) => void;
  /** When the provider reported a failure in-stream, return an error carrying that message instead of raw JSONL. */
  describeFailure: (error: unknown) => Error | null;
}

/** Streamed-delta length for a Claude `stream_event` line, or null when the line is not one. */
function partialDeltaLength(line: string): number | null {
  if (!line.includes('"stream_event"')) {
    return null;
  }
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(line);
  } catch {
    return null;
  }
  if (event.type !== "stream_event") {
    return null;
  }
  const inner = event.event as Record<string, unknown> | undefined;
  if (inner?.type !== "content_block_delta") {
    return 0;
  }
  const delta = inner.delta as Record<string, unknown> | undefined;
  if (typeof delta?.text === "string") {
    return delta.text.length;
  }
  if (typeof delta?.partial_json === "string") {
    return delta.partial_json.length;
  }
  return 0;
}

function createCliStreamObserver(provider: CliProviderName, onEvent: (event: CliStreamEvent) => void): CliStreamObserver {
  const parser = provider === "claude" ? new ClaudeStreamParser() : new CodexStreamParser();
  let outputChars = 0;
  return {
    consumeLine(line) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) {
        return;
      }
      const deltaLength = partialDeltaLength(trimmed);
      if (deltaLength !== null) {
        if (deltaLength > 0) {
          outputChars += deltaLength;
          onEvent({ kind: "output", chars: outputChars });
        }
        return;
      }
      for (const event of parser.consume(trimmed)) {
        onEvent(event);
      }
    },
    describeFailure(error) {
      const outcome = parser.outcome();
      if (!outcome.sawResult || outcome.ok || !outcome.text.trim()) {
        return null;
      }
      const code = error instanceof CliInvocationError ? error.code : null;
      const signal = error instanceof CliInvocationError ? error.signal : null;
      return new CliInvocationError(`${provider}: ${outcome.text.trim()}`, { code, signal, output: outcome.text.trim() });
    }
  };
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20
};
const DESCRIBED_CHANGES = /\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\s+(?:[a-z-]+\s+){0,2}?(?:cuts?|edits?|changes?|suggestions?|revisions?|deletions?|trims?|replacements?|fixes|rewrites?|tweaks?|proposals?)\b/gi;

/**
 * How many changes a reply's message claims ("These ten cuts save…", "12
 * suggestions"), or null when it names no count. Used to notice a model that
 * summarised more than it returned.
 */
export function describedChangeCount(message: string): number | null {
  let max: number | null = null;
  for (const match of message.matchAll(DESCRIBED_CHANGES)) {
    const token = match[1].toLowerCase();
    const value = /^\d+$/.test(token) ? Number(token) : NUMBER_WORDS[token];
    if (value && (max === null || value > max)) {
      max = value;
    }
  }
  return max;
}

/**
 * One automatic follow-up turn, in the same thread when there is one, for two
 * things a one-shot model gets wrong: writing "these ten cuts…" and returning
 * one item (the budget went to thinking and the array stopped short), and
 * quoting an original that is not in the document even after anchor repair.
 * The follow-up asks for the missing items and for exact re-quotes of the
 * unplaced ones, then merges what comes back. Bounded to a single follow-up.
 */
/**
 * Sentence vetting for a one-shot reply (sentence-vetting.ts): each changed
 * sentence is checked on its own; suggestions with objections go back to the
 * model in one follow-up turn, which combines the corrections; the revised
 * ones are checked again, and objections still open after that are shown on
 * the card.
 */
async function vetOneShotReply(
  provider: CliProviderName,
  request: AiRequest,
  response: AiResponse,
  runOptions: AiRunOptions,
  threadId: string | null,
  vetter: SentenceVetter | null = defaultVetter(provider, request)
): Promise<AiResponse> {
  if (!vetter || runOptions.signal?.aborted) {
    return response;
  }
  const isVettable = (suggestion: AiSuggestion) => (suggestion.kind ?? "text") === "text" && !suggestion.commentOnly;
  const label = providerLabel(provider);
  const vet = (suggestions: AiSuggestion[]) => vetEdits(suggestions, {
    instruction: request.userInstruction ?? request.instruction,
    documentText: request.documentText,
    vetter,
    signal: runOptions.signal,
    onProgress: (done, total) => {
      if (total) {
        setAiProgress(provider, `Vetting changed sentences one by one (${done} of ${total})`, undefined, request.requestedBy ?? null);
      }
    }
  });
  const candidates = response.suggestions.filter(isVettable);
  if (!candidates.length) {
    return response;
  }
  const first = await vet(candidates);
  const checked = first.reduce((sum, result) => sum + result.checked, 0);
  const failures = first.flatMap((result) => result.failures);
  // A check that could not run holds nothing back, but the author is told it did not happen.
  const unchecked = failures.length
    ? `; ${failures.length} check${failures.length === 1 ? "" : "s"} could not run (${failures[0].slice(0, 160)}), so ${failures.length === 1 ? "that sentence is" : "those sentences are"} unvetted`
    : "";
  const flagged = candidates.flatMap((suggestion, index) => (first[index].objections.length ? [{ suggestion, objections: first[index].objections }] : []));
  if (!flagged.length) {
    return checked ? { ...response, message: `${response.message}\n\n(Vetting: ${checked} changed sentence${checked === 1 ? "" : "s"} checked one by one${unchecked || "; all sound"}.)` } : response;
  }
  setAiProgress(provider, `Vetting flagged ${flagged.length} suggestion${flagged.length === 1 ? "" : "s"} — ${label} is revising ${flagged.length === 1 ? "it" : "them"}`, undefined, request.requestedBy ?? null);
  const instruction = [
    `A careful sentence-by-sentence check flagged ${flagged.length === 1 ? "this suggestion" : `these ${flagged.length} suggestions`}. For each, combine the corrections into the suggestion (keep what was not flagged) and return it again with exactly the same original, one suggestion each:`,
    ...flagged.map(({ suggestion, objections }) => `- "${suggestion.title}" (original ${JSON.stringify(suggestion.original.length > 160 ? `${suggestion.original.slice(0, 157)}…` : suggestion.original)}): ${describeObjections(objections)}`),
    "Plus a one-line message. Return nothing else."
  ].join("\n");
  const followUp: AiRequest = {
    ...request,
    agentSessionId: threadId,
    conversation: [
      ...(request.conversation ?? []),
      { role: "user", content: request.instruction },
      { role: "assistant", content: response.message }
    ],
    instruction
  };
  const revisedByOriginal = new Map<string, AiSuggestion>();
  let followUpError: string | null = null;
  try {
    const sameThread = provider === "codex" && threadId ? fullDocumentInPrompt(request) : null;
    const promptOptions: CliPromptOptions = provider === "codex" && threadId
      ? { reportedDecisions: conversationDecisionStates(request), heldAttachments: attachmentHashes(request), ...(sameThread !== null ? { documentDelta: describeDocumentDelta(sameThread, sameThread) } : {}) }
      : {};
    const raw = await runCli(provider, buildCliPrompt(followUp, promptOptions), runOptions, request.modelOptions ?? null, provider === "codex" ? threadId : null);
    for (const suggestion of parseCliResponseDetailed(provider, raw, followUp).response.suggestions) {
      revisedByOriginal.set(normalizeWhitespace(suggestion.original), suggestion);
    }
  } catch (error) {
    if (runOptions.signal?.aborted) {
      return response;
    }
    followUpError = formatCliDiagnostic(error instanceof Error ? error.message : String(error));
  }
  // Each flagged suggestion keeps its id and ref (the reply places it by ref); only its text and reasoning change.
  const revised = flagged.map(({ suggestion }) => {
    const fresh = revisedByOriginal.get(normalizeWhitespace(suggestion.original));
    return fresh ? { ...suggestion, title: fresh.title || suggestion.title, replacement: fresh.replacement, rationale: fresh.rationale || suggestion.rationale, ...(fresh.emphasis ? { emphasis: fresh.emphasis } : {}) } : null;
  });
  const second = await vet(revised.filter((suggestion): suggestion is AiSuggestion => suggestion !== null));
  let cursor = 0;
  const finalById = new Map<string, AiSuggestion>();
  let resolved = 0;
  flagged.forEach(({ suggestion, objections }, index) => {
    const fresh = revised[index];
    const open = fresh ? second[cursor++].objections : objections;
    const base = fresh ?? suggestion;
    if (!open.length) {
      resolved += 1;
    }
    finalById.set(suggestion.id, open.length ? { ...base, rationale: `${base.rationale}${base.rationale ? "\n\n" : ""}${unresolvedNote(open)}` } : base);
  });
  const suggestions = response.suggestions.map((suggestion) => finalById.get(suggestion.id) ?? suggestion);
  const open = flagged.length - resolved;
  const note = `Vetting: ${checked} changed sentence${checked === 1 ? "" : "s"} checked one by one; ${flagged.length} suggestion${flagged.length === 1 ? " was" : "s were"} flagged and sent back${resolved ? `, ${resolved} revised and passed` : ""}${open ? `, ${open} still ${open === 1 ? "has" : "have"} open concerns, shown on the card` : ""}${unchecked}${followUpError ? ` (the revision turn failed: ${followUpError})` : ""}.`;
  return { ...response, suggestions, message: `${response.message}\n\n(${note})` };
}

function defaultVetter(provider: CliProviderName, request: AiRequest): SentenceVetter | null {
  if (!vettingEnabled() || draftContext.getStore()) {
    return null;
  }
  const runner = vettingCliRunner(provider);
  return runner ? cliSentenceVetter(runner, request.modelOptions ?? null) : null;
}

async function completeReply(
  provider: CliProviderName,
  request: AiRequest,
  response: AiResponse,
  unplaced: UnplacedSuggestion[],
  runOptions: AiRunOptions,
  threadId: string | null
): Promise<AiResponse> {
  const claimed = describedChangeCount(response.message);
  const returned = response.suggestions.length;
  const underDelivered = claimed !== null && claimed >= 2 && claimed <= 60 && returned < claimed;
  const requotes = unplaced.slice(0, 20);
  if ((!underDelivered && !requotes.length) || runOptions.signal?.aborted) {
    return response;
  }
  const label = providerLabel(provider);
  const stage = [
    underDelivered ? `described ${claimed} changes but returned ${returned}` : null,
    requotes.length ? `${requotes.length} quote${requotes.length === 1 ? "" : "s"} did not match the document` : null
  ].filter(Boolean).join("; ");
  setAiProgress(provider, `${label} ${stage} — asking once more`, undefined, request.requestedBy ?? null);
  const already = response.suggestions.map((suggestion) => `"${suggestion.title}"`).join(", ");
  const clipQuote = (text: string) => (text.length > 160 ? `${text.slice(0, 157)}…` : text);
  const instruction = [
    underDelivered
      ? `Your previous reply described ${claimed} changes but its suggestions array contained only ${returned}. Return the remaining ${(claimed ?? 0) - returned} now as suggestions — each with the exact original text copied verbatim from the document and its replacement (an empty replacement deletes the passage).`
      : null,
    requotes.length
      ? [
          `${requotes.length === 1 ? "This suggestion" : `These ${requotes.length} suggestions`} could not be placed because the original text was not found verbatim in the document. Re-quote each one by copying the document's exact text — no corrections, no reformatting — and return it again with the same replacement, one suggestion each:`,
          ...requotes.map((entry) => {
            const nearest = nearestDocumentExcerpt(request.documentText, entry.original);
            return `- "${entry.title}": you quoted ${JSON.stringify(clipQuote(entry.original))}${nearest ? `; the document reads ${JSON.stringify(clipQuote(nearest))}` : "; nothing similar was found — quote a passage that exists"}.`;
          })
        ].join("\n")
      : null,
    `Plus a one-line message. Return nothing else${returned ? `; do not repeat the ${returned} already accepted: ${already}` : ""}.`
  ].filter((line): line is string => line !== null).join("\n");
  const followUp: AiRequest = {
    ...request,
    agentSessionId: threadId,
    conversation: [
      ...(request.conversation ?? []),
      { role: "user", content: request.instruction },
      { role: "assistant", content: response.message }
    ],
    instruction
  };
  try {
    // In the same Codex thread nothing has changed since the turn it follows: no recap, no second copy of the document.
    const sameThread = provider === "codex" && threadId ? fullDocumentInPrompt(request) : null;
    const promptOptions: CliPromptOptions = provider === "codex" && threadId
      ? { reportedDecisions: conversationDecisionStates(request), heldAttachments: attachmentHashes(request), ...(sameThread !== null ? { documentDelta: describeDocumentDelta(sameThread, sameThread) } : {}) }
      : {};
    const raw = await runCli(provider, buildCliPrompt(followUp, promptOptions), runOptions, request.modelOptions ?? null, provider === "codex" ? threadId : null);
    const more = parseCliResponseDetailed(provider, raw, followUp);
    const seen = new Set(response.suggestions.map((suggestion) => normalizeWhitespace(suggestion.original)));
    const fresh = more.response.suggestions
      .filter((suggestion) => !seen.has(normalizeWhitespace(suggestion.original)))
      .map((suggestion, index) => ({ ...suggestion, ref: `S${returned + index + 1}` }));
    const stillUnplaced = requotes.length - Math.min(requotes.length, fresh.length);
    const noteParts = [
      underDelivered ? `${label} first returned ${returned} of the ${claimed} changes it described` : null,
      requotes.length ? `${requotes.length} quote${requotes.length === 1 ? "" : "s"} did not match the document` : null
    ].filter(Boolean).join("; ");
    if (!fresh.length) {
      return { ...response, message: `${response.message}\n\n(${noteParts}; an automatic follow-up produced no further exact-source edits.)` };
    }
    return {
      ...response,
      suggestions: [...response.suggestions, ...fresh],
      message: `${response.message}\n\n(${noteParts}; ${fresh.length} suggestion${fresh.length === 1 ? "" : "s"} came from an automatic follow-up${stillUnplaced > 0 && requotes.length ? `, ${stillUnplaced} still could not be placed` : ""}.)`
    };
  } catch (error) {
    if (runOptions.signal?.aborted) {
      return response;
    }
    return { ...response, message: `${response.message}\n\n(${label} ${stage}; the follow-up failed: ${formatCliDiagnostic(error instanceof Error ? error.message : String(error))}.)` };
  }
}

/** Parse the reply and publish the validation step so the UI never sits on a stale "writing" stage. */
function parseCliProgressedResponse(provider: CliProviderName, raw: string, request: AiRequest): AiResponse {
  setAiProgress(provider, "Checking the suggestions against the document", undefined, request.requestedBy ?? null);
  return parseCliResponse(provider, raw, request);
}

function writeCliSchemaFile(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "nebula-writer-schema-"));
  const path = join(dir, "ai-response.schema.json");
  writeFileSync(path, JSON.stringify(AI_RESPONSE_SCHEMA, null, 2), "utf8");
  return { dir, path };
}

export function parseCliResponse(provider: CliProviderName, raw: string, request: AiRequest): AiResponse {
  return parseCliResponseDetailed(provider, raw, request).response;
}

/** A suggestion the model wrote that could not be anchored even after repair — what a re-quote follow-up needs. */
interface UnplacedSuggestion {
  title: string;
  original: string;
  replacement: string;
}

function parseCliResponseDetailed(provider: CliProviderName, raw: string, request: AiRequest): { response: AiResponse; unplaced: UnplacedSuggestion[] } {
  const cleanedRaw = sanitizeCliOutput(raw);
  const parsed = parseStructuredResponse(cleanedRaw);
  if (!parsed) {
    return {
      response: {
        provider,
        message: isEventStreamWithoutAnswer(cleanedRaw)
          ? `The ${provider} CLI ended the turn without an answer${lastTranscriptPath ? ` (transcript: ${lastTranscriptPath})` : ""}. Send the request again.`
          : formatCliDiagnostic(cleanedRaw) || `The ${provider} provider returned an empty response.`,
        suggestions: []
      },
      unplaced: []
    };
  }

  // Every candidate is examined so malformed ones are reported, not lost
  // (normalizeSuggestion treats an explicit empty replacement as a deletion
  // and only a missing one as malformed).
  const candidates = (parsed.suggestions ?? []).filter((item): item is Partial<AiSuggestion> => Boolean(item) && typeof item === "object");
  const suggestionLimit = requestedSuggestionLimit(request);
  const limitedCandidates = suggestionLimit === null ? candidates : candidates.slice(0, suggestionLimit);
  // Refs follow the model's own array order so `[S3]` in its message means
  // the third suggestion it wrote, even when an earlier one was filtered out.
  const suggestions: AiSuggestion[] = [];
  const skipped: Array<{ title: string; reason: SkipReason }> = [];
  const repaired: Array<{ title: string; note: string }> = [];
  const unplaced: UnplacedSuggestion[] = [];
  limitedCandidates.forEach((item, index) => {
    const outcome = normalizeSuggestion(item, request);
    const title = String(item.title ?? "").trim() || `suggestion ${index + 1}`;
    if ("suggestion" in outcome) {
      suggestions.push({ ...outcome.suggestion, ref: `S${index + 1}` });
      if (outcome.note) {
        repaired.push({ title, note: outcome.note });
      }
    } else {
      skipped.push({ title, reason: outcome.skipped });
      if (outcome.skipped === "not-found") {
        unplaced.push({ title, original: String(item.original ?? ""), replacement: String(item.replacement ?? "") });
      }
    }
  });
  const message = agentReplyText(parsed.message || `The ${provider} provider returned ${suggestions.length} exact-source suggestion${suggestions.length === 1 ? "" : "s"}.`);
  const notes = [
    ...(repaired.length ? [`${repaired.length} quote${repaired.length === 1 ? " was" : "s were"} repaired to match the document exactly: ${repaired.slice(0, 3).map((entry) => `"${entry.title}" (${entry.note})`).join("; ")}${repaired.length > 3 ? `, +${repaired.length - 3} more` : ""}.`] : []),
    ...(skipped.length ? [describeSkippedSuggestions(skipped)] : [])
  ];

  return {
    response: {
      provider,
      message: notes.length ? `${message} ${notes.join(" ")}` : message,
      suggestions
    },
    unplaced
  };
}

type SkipReason = "not-found" | "no-change" | "malformed" | "image" | "table";

/**
 * Name what was dropped and why, so a reviewer can tell "the model misquoted
 * three passages" from "it proposed nothing new" instead of guessing.
 */
function describeSkippedSuggestions(skipped: Array<{ title: string; reason: SkipReason }>): string {
  const byReason = new Map<SkipReason, string[]>();
  for (const entry of skipped) {
    byReason.set(entry.reason, [...(byReason.get(entry.reason) ?? []), entry.title]);
  }
  const label: Record<SkipReason, (count: number) => string> = {
    "not-found": (count) => `${count} because ${count === 1 ? "its" : "their"} original text was not found verbatim in the document`,
    "no-change": (count) => `${count} because ${count === 1 ? "it" : "they"} changed nothing`,
    "malformed": (count) => `${count} because ${count === 1 ? "it was" : "they were"} malformed (no replacement text)`,
    "image": (count) => `${count} because ${count === 1 ? "its" : "their"} image replacement was invalid (no such image index, or the file is missing, too large, or not PNG/JPEG/GIF/WebP)`,
    "table": (count) => `${count} because ${count === 1 ? "its" : "their"} table change was invalid (no such table, a malformed grid, no change, or an insert anchor not found in the document)`
  };
  const parts = (["not-found", "no-change", "malformed", "image", "table"] as SkipReason[])
    .filter((reason) => byReason.has(reason))
    .map((reason) => {
      const titles = byReason.get(reason) ?? [];
      const shown = titles.slice(0, 3).map((title) => `"${title.length > 60 ? `${title.slice(0, 57)}…` : title}"`).join(", ");
      return `${label[reason](titles.length)} (${shown}${titles.length > 3 ? `, +${titles.length - 3} more` : ""})`;
    });
  return `${skipped.length} suggestion${skipped.length === 1 ? " was" : "s were"} skipped: ${parts.join("; ")}.`;
}

function requestedSuggestionLimit(request: AiRequest): number | null {
  return typeof request.maxSuggestions === "number" && Number.isSafeInteger(request.maxSuggestions) && request.maxSuggestions > 0
    ? request.maxSuggestions
    : null;
}

type CliSuggestionPayload = {
  message?: string;
  suggestions?: Array<Partial<AiSuggestion>>;
};

function parseStructuredResponse(raw: string): CliSuggestionPayload | null {
  // Streamed output can carry several payload-shaped messages: with a JSON
  // output schema in force, a model's "I'll assess this…" preamble arrives as
  // {message, suggestions: []} before the real answer. So scan every line,
  // keep every payload, and let the final one win — preferring the last that
  // actually carries suggestions over a trailing "done" note.
  const payloads: CliSuggestionPayload[] = [];
  const streamedTextFragments: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const candidates = parseJsonLineCandidates(line);
    for (const candidate of candidates) {
      try {
        const parsedValue = JSON.parse(candidate);
        const payload = payloadFromValue(parsedValue);
        if (payload) {
          payloads.push(payload);
          continue;
        }
        streamedTextFragments.push(...extractStreamedTextFragments(parsedValue));
      } catch {
        // Ignore malformed fragments from mixed output.
      }
    }
  }
  if (payloads.length) {
    return selectFinalPayload(payloads);
  }

  // A single (possibly pretty-printed or fenced) JSON document.
  try {
    const direct = payloadFromValue(JSON.parse(extractJson(raw)));
    if (direct) {
      return direct;
    }
  } catch {
    // Fall through to streamed fragments.
  }

  if (streamedTextFragments.length > 0) {
    const payload = payloadFromValue(streamedTextFragments.join(""));
    if (payload) {
      return payload;
    }
  }

  return null;
}

/** True when the output is only stream events (thread/turn started…) with no answer in them — an interrupted or empty turn. */
function isEventStreamWithoutAnswer(raw: string): boolean {
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) {
    return false;
  }
  for (const line of lines) {
    if (!line.startsWith("{")) {
      return false;
    }
    try {
      const event = JSON.parse(line) as { type?: unknown; item?: { type?: unknown } };
      if (typeof event.type !== "string" || event.type === "result" || event.item?.type === "agent_message") {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export function selectFinalPayload(payloads: CliSuggestionPayload[]): CliSuggestionPayload {
  const withSuggestions = payloads.filter((payload) => Array.isArray(payload.suggestions) && payload.suggestions.length > 0);
  const pool = withSuggestions.length ? withSuggestions : payloads;
  return pool[pool.length - 1];
}

function parseJsonLineCandidates(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed) {
    return [];
  }

  // Accept SSE-style streamed output where JSON is prefixed by `data:`.
  const dataPrefix = "data:";
  if (trimmed.startsWith(dataPrefix)) {
    const value = trimmed.slice(dataPrefix.length).trim();
    if (!value || value === "[DONE]") {
      return [];
    }
    const prefixedDataCandidates = extractInlineJsonCandidates(value);
    return prefixedDataCandidates.length ? prefixedDataCandidates : looksLikeJson(value) ? [value] : [];
  }

  return extractInlineJsonCandidates(trimmed);
}

function looksLikeJson(value: string): boolean {
  return value.startsWith("{") || value.startsWith("[") || value.startsWith('"');
}

function extractInlineJsonCandidates(value: string): string[] {
  const candidates: string[] = [];
  const direct = parseableJsonCandidate(value);
  if (direct) {
    candidates.push(direct);
  }

  for (const candidate of extractBalancedJsonCandidates(value)) {
    if (!candidates.includes(candidate)) {
      candidates.push(candidate);
    }
  }

  return candidates;
}

function parseableJsonCandidate(value: string): string | null {
  const trimmed = value.trim();
  if (!looksLikeJson(trimmed)) {
    return null;
  }

  try {
    JSON.parse(trimmed);
    return trimmed;
  } catch {
    const extracted = extractJson(trimmed).trim();
    if (extracted === trimmed || !looksLikeJson(extracted)) {
      return null;
    }
    try {
      JSON.parse(extracted);
      return extracted;
    } catch {
      return null;
    }
  }
}

function extractBalancedJsonCandidates(value: string): string[] {
  const candidates: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char !== "{" && char !== "[") {
      continue;
    }
    const end = findBalancedJsonEnd(value, index);
    if (end === null) {
      continue;
    }
    const candidate = value.slice(index, end + 1).trim();
    try {
      JSON.parse(candidate);
      candidates.push(candidate);
      index = end;
    } catch {
      // Keep scanning; this may be a log fragment before the real payload.
    }
  }
  return candidates;
}

function findBalancedJsonEnd(value: string, start: number): number | null {
  const opener = value[start];
  const firstCloser = opener === "{" ? "}" : opener === "[" ? "]" : null;
  if (!firstCloser) {
    return null;
  }

  const stack = [firstCloser];
  let inString = false;
  let escaped = false;
  for (let index = start + 1; index < value.length; index += 1) {
    const char = value[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "\"") {
        inString = false;
      }
      continue;
    }

    if (char === "\"") {
      inString = true;
      continue;
    }
    if (char === "{") {
      stack.push("}");
      continue;
    }
    if (char === "[") {
      stack.push("]");
      continue;
    }
    if (char === stack[stack.length - 1]) {
      stack.pop();
      if (!stack.length) {
        return index;
      }
    }
  }
  return null;
}

function payloadFromValue(value: unknown, depth = 0): CliSuggestionPayload | null {
  if (depth > 12 || !value) {
    return null;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const payload = payloadFromValue(item, depth + 1);
      if (payload) {
        return payload;
      }
    }
    return null;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    try {
      return payloadFromValue(JSON.parse(extractJson(trimmed)), depth + 1);
    } catch {
      return null;
    }
  }

  if (typeof value !== "object") {
    return null;
  }

  const record = value as Record<string, unknown>;
  if (Array.isArray(record.suggestions)) {
    return {
      message: typeof record.message === "string" ? record.message : undefined,
      suggestions: record.suggestions as Array<Partial<AiSuggestion>>
    };
  }

  const nestedKeys = [
    "response",
    "result",
    "structured_output",
    "output",
    "data",
    "message",
    "content",
    "text",
    "output_text",
    "params",
    "item",
    "msg"
  ];
  for (const key of nestedKeys) {
    const payload = payloadFromValue(record[key], depth + 1);
    if (payload) {
      return payload;
    }
  }

  return null;
}

function extractStreamedTextFragments(value: unknown, depth = 0): string[] {
  if (depth > 12 || value === null || value === undefined) {
    return [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) => extractStreamedTextFragments(item, depth + 1));
  }

  if (typeof value !== "object") {
    return [];
  }

  const record = value as Record<string, unknown>;
  const fragments: string[] = [];

  if (typeof record.delta === "string") {
    fragments.push(record.delta);
  }

  if (
    record.type === "content_block_delta"
    && record.delta
    && typeof record.delta === "object"
    && (record.delta as Record<string, unknown>).type === "text_delta"
    && typeof (record.delta as Record<string, unknown>).text === "string"
  ) {
    fragments.push((record.delta as Record<string, unknown>).text as string);
  }

  if (
    (record.type === "output_text" || record.type === "text_delta")
    && typeof record.text === "string"
  ) {
    fragments.push(record.text);
  }

  if (typeof record.output_text === "string") {
    fragments.push(record.output_text);
  }

  const nestedKeys = ["response", "result", "output", "data", "message", "content", "item", "event", "params", "msg"];
  for (const key of nestedKeys) {
    fragments.push(...extractStreamedTextFragments(record[key], depth + 1));
  }

  return fragments;
}

const DELETION_TITLE = /^\s*(delete|remove|cut|drop|strike)\b/i;
const DELETION_RATIONALE = /\b(delet\w*|remov\w*|cut(ting)?|drop\w*|strik\w*)\b/i;

/**
 * Models forced to fill a required `replacement` while meaning "delete this"
 * have been seen to emit filler ("Also, it does not seem possible for us to
 * make it any better.") that would land verbatim in the document. A
 * suggestion whose title and rationale both describe a deletion, and whose
 * replacement is neither a trimmed form of the original nor text from the
 * document, is a deletion.
 */
function isDisguisedDeletion(item: Partial<AiSuggestion>, original: string, replacement: string, documentText: string): boolean {
  if (!replacement || !DELETION_TITLE.test(String(item.title ?? "")) || !DELETION_RATIONALE.test(String(item.rationale ?? ""))) {
    return false;
  }
  const normalizedOriginal = normalizeWhitespace(original).toLowerCase();
  const normalizedReplacement = normalizeWhitespace(replacement).toLowerCase();
  if (normalizedOriginal.includes(normalizedReplacement) || normalizeWhitespace(documentText).toLowerCase().includes(normalizedReplacement)) {
    return false;
  }
  const words = (text: string) => new Set(text.split(/[^a-z0-9]+/).filter((word) => word.length > 3));
  const originalWords = words(normalizedOriginal);
  const shared = [...words(normalizedReplacement)].filter((word) => originalWords.has(word)).length;
  return shared <= 1;
}

function normalizeSuggestion(item: Partial<AiSuggestion>, request: AiRequest): { suggestion: AiSuggestion; note?: string } | { skipped: SkipReason } {
  if (isImageCandidate(item)) {
    const verdict = validateImageCandidate(item, request.documentImages ?? [], request);
    return verdict.ok ? { suggestion: verdict.suggestion } : { skipped: "image" };
  }
  if (isTableCandidate(item)) {
    const verdict = validateTableCandidate(item, request);
    return verdict.ok ? { suggestion: verdict.suggestion } : { skipped: "table" };
  }
  const quotedOriginal = parseQuotedText(item.original);
  const quotedReplacement = parseQuotedReplacement(item.replacement);
  const original = quotedOriginal.text;
  let replacement = quotedReplacement.text;
  let deletionRescued = false;
  if (!original) {
    return { skipped: "malformed" };
  }
  if (isDisguisedDeletion(item, original, replacement, request.documentText)) {
    replacement = "";
    deletionRescued = true;
  }
  // An explicit empty string proposes deleting the original (same contract as
  // the agentic staging tool); a missing field is malformed.
  if (!replacement && typeof item.replacement !== "string" && !deletionRescued) {
    return { skipped: "malformed" };
  }
  if (normalizeWhitespace(original) === normalizeWhitespace(replacement) && sameEmphasisSpans(quotedOriginal.spans, quotedReplacement.spans)) {
    return { skipped: "no-change" };
  }

  const selectionText = request.mode === "selection" ? request.selection?.text ?? "" : "";
  const inSelection = request.mode === "selection" && containsAnchoredText(selectionText, original);
  let anchoredOriginal = original;
  let anchoredReplacement = replacement;
  let note: string | undefined;
  if (!inSelection && !containsAnchoredText(request.documentText, original)) {
    // Self-healing: snap a near-miss quote to the document's exact text.
    const repaired = repairAnchor(request.documentText, original, replacement);
    if (!repaired) {
      return { skipped: "not-found" };
    }
    anchoredOriginal = repaired.original;
    anchoredReplacement = repaired.replacement;
    note = repaired.note;
  }

  const commentOnly = item.commentOnly === true || replacementRequiresAuthorConfirmation(anchoredReplacement);
  const anchor = suggestionAnchorFor(request.documentText, anchoredOriginal, inSelection ? request.selection?.from ?? null : null);
  const emphasis = stagedEmphasis({
    documentEmphasis: request.documentEmphasis,
    anchorOffset: anchor?.offset ?? null,
    original: anchoredOriginal,
    quotedReplacement,
    replacement: anchoredReplacement,
    explicit: quotedOriginal.marked || quotedReplacement.marked
  });
  return { ...(note ? { note } : {}), suggestion: {
    ...(commentOnly ? { commentOnly: true } : {}),
    ...(emphasis ? { emphasis } : {}),
    id: randomUUID(),
    title: item.title || "Revise passage",
    original: anchoredOriginal,
    replacement: anchoredReplacement,
    rationale: `${item.rationale || "Proposed by the selected local AI provider."}${deletionRescued ? " (The provider wrote placeholder text instead of an empty replacement; it was discarded and this is proposed as a deletion.)" : ""}`,
    confidence: normalizeConfidence(item.confidence),
    target: inSelection ? "selection" : "global",
    range: inSelection ? request.selection ?? null : null,
    anchor,
    status: "pending"
  } };
}


function extractJson(raw: string): string {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    return fenced[1].trim();
  }
  const first = raw.indexOf("{");
  const last = raw.lastIndexOf("}");
  if (first >= 0 && last > first) {
    return extractBalancedJsonCandidates(raw.slice(first, last + 1))[0] ?? raw.slice(first, last + 1);
  }
  return raw;
}

function sanitizeCliOutput(raw: string): string {
  return raw
    .replace(/^\uFEFF/, "")
    .replace(/\u0000/g, "")
    .replace(/\u001B\[[0-9;]*m/g, "")
    .trim();
}

/** Past this an agent's reply is runaway output, not an answer: its end is cut, with a note. */
const MAX_AGENT_REPLY_CHARS = 60_000;

/**
 * An agent's answer as the user reads it: cleaned of terminal codes and kept
 * whole. Diagnostics (error output, unparseable output) are trimmed in the
 * middle by formatCliDiagnostic; a reply must not be, or a long answer loses
 * its middle to "... provider output truncated ...".
 */
function agentReplyText(value: string): string {
  const cleaned = sanitizeCliOutput(value);
  return cleaned.length <= MAX_AGENT_REPLY_CHARS
    ? cleaned
    : `${cleaned.slice(0, MAX_AGENT_REPLY_CHARS)}\n\n(The reply ran past ${MAX_AGENT_REPLY_CHARS.toLocaleString("en-US")} characters; the rest is not shown.)`;
}

function formatCliDiagnostic(value: string): string {
  const cleaned = sanitizeCliOutput(value);
  if (cleaned.length <= MAX_CLI_DIAGNOSTIC_CHARS) {
    return cleaned;
  }

  const marker = "\n... provider output truncated ...\n";
  const sliceBudget = MAX_CLI_DIAGNOSTIC_CHARS - marker.length;
  const headLength = Math.ceil(sliceBudget / 2);
  const tailLength = Math.floor(sliceBudget / 2);
  return `${cleaned.slice(0, headLength)}${marker}${cleaned.slice(-tailLength)}`;
}

function providerLabel(provider: CliProviderName): string {
  return providerCliName(provider);
}
