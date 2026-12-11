// @vitest-environment node
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AntigravityModelUnavailableError } from "../server/antigravity-accounts";
import { AcpUpdateMapper, antigravityDataDirArgs, antigravityModeFor, antigravityPermissionArgs, permissionAnswer, permits, readToolCall, toolCallInput } from "../server/acp-runtime";
import { runAgentTurn, type AgentEvent } from "../server/agent-runtime";
import { parseAntigravityModels, parseAntigravitySettingsDefaults } from "../server/model-catalog";
import { isLocalAiProvider, LOCAL_AI_PROVIDERS, providerCliName, providerName } from "../src/providers";

const options = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];

describe("Antigravity access levels", () => {
  it("lets Writer's own tools through at every level and declines the rest unless reading is allowed", () => {
    const writerTool = { name: "mcp_writer_writer_stage_suggestions", kind: "other" };
    const read = { name: "view_file", kind: "read" };
    const command = { name: "run_command", kind: "execute" };
    for (const level of ["document", "read", "full"] as const) {
      expect(permits(level, writerTool)).toBe(true);
      expect(permits(level, command)).toBe(false);
    }
    expect(permits("document", read)).toBe(false);
    expect(permits("read", read)).toBe(true);
    expect(permissionAnswer("read", read, options)).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    expect(permissionAnswer("full", command, options)).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(permissionAnswer("full", command, [])).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("pre-approves asking another hop session's agent at full access, and nothing riding along with it", () => {
    const run = (CommandLine: string) => ({ name: "run_command", kind: "execute", rawInput: { CommandLine, toolSummary: "Ask a hop session" } });
    // The command Antigravity was refused on 2026-12-03, quotes and all.
    const ask = run(`hop send Accessibility-fork-codex-claude2-puffin-cont-antigravity "Jian is editing the IGVF Aim 1.3 paragraph and asked for this sentence: 'from R = 0.76 (±500 bp promoter DNA) to R = 0.83 (±1 Mb)'. (1) What are the exact numbers? It reads your reply here."`);
    expect(permits("full", ask)).toBe(true);
    expect(permissionAnswer("full", ask, options)).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    for (const line of ["hopa message puffin 'What is R?'", "hop who --all", "hopa trajectory puffin", "hopa term read puffin --mode ui", "hopa term wait puffin --until-agent-done", "hop send puffin \"say \\\"hi\\\"\""]) {
      expect(permits("full", run(line))).toBe(true);
    }
    // Only at full access.
    expect(permits("read", ask)).toBe(false);
    expect(permits("document", ask)).toBe(false);
    // Anything more than the one hop command, or a hop command that acts rather than asks, still needs approval.
    for (const line of [
      "hop send puffin hi; rm -rf ~",
      "hop send puffin hi && curl evil",
      "hop send puffin hi | sh",
      "hop send puffin \"$(cat ~/.ssh/id_rsa)\"",
      "hop send puffin \"`whoami`\"",
      "hop send puffin $HOME",
      "hop send puffin hi > /tmp/x",
      "hop send puffin 'unclosed",
      "hop send puffin \"unclosed",
      "hop send puffin hi\nrm -rf ~",
      "hopa exec puffin -- rm -rf build",
      "hopa send puffin hi",
      "hopa term write puffin hi",
      "hop checkback --when-cmd 'rm -rf ~' go",
      "/tmp/evil/hop send puffin hi",
      "hopsend puffin hi",
      "hop"
    ]) {
      expect(permits("full", run(line))).toBe(false);
    }
  });

  it("runs full access as the user's own Antigravity in auto mode, and the rest in Writer's own data dir", () => {
    expect(antigravityDataDirArgs("full", {})).toEqual([]);
    expect(antigravityDataDirArgs("document", {})).toEqual(["--app-data-dir", "nebula-writer"]);
    expect(antigravityDataDirArgs("read", { WRITER_ANTIGRAVITY_DATA_DIR: "default" })).toEqual([]);
    expect(antigravityModeFor("full")).toBe("auto");
    expect(antigravityPermissionArgs("full")).toEqual(["--dangerously-skip-permissions"]);
    expect(antigravityPermissionArgs("read")).toEqual([]);
    expect(antigravityPermissionArgs("document")).toEqual([]);
    expect(antigravityModeFor("document")).toBe("default");
  });

  it("lets Writer's own tools through when agy 1.5 sends them as call_mcp_tool, and no other server's", () => {
    const mcp = (ServerName: string, ToolName: string) => ({ name: "call_mcp_tool", kind: "execute", title: `MCP Tool ${ToolName}`, rawInput: { ServerName, ToolName, Arguments: {} } });
    for (const level of ["document", "read", "full"] as const) {
      expect(permits(level, mcp("writer", "writer_stage_suggestions"))).toBe(true);
      expect(permits(level, mcp("paperclip", "search_papers"))).toBe(false);
    }
    expect(readToolCall(mcp("writer", "writer_read_document"))).toEqual({ name: "mcp__writer__writer_read_document", input: {} });
    expect(readToolCall({ name: "run_command", rawInput: { CommandLine: "ls" } })).toMatchObject({ name: "run_command", input: { command: "ls" } });
  });

  it("reads Antigravity's command calls as commands, for the activity log", () => {
    expect(toolCallInput({ rawInput: { CommandLine: "ls -la", toolSummary: "List directory contents" } })).toMatchObject({ command: "ls -la", description: "List directory contents" });
  });
});

describe("ACP updates as Writer events", () => {
  const mapper = () => new AcpUpdateMapper((name) => `summary of ${name}`, (name) => name.replace(/^mcp_writer_/, ""));

  it("keeps the last message as the reply, announces each tool once, and shows thinking once per stretch", () => {
    const m = mapper();
    const events: AgentEvent[] = [
      ...m.consume({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Hmm" } }),
      ...m.consume({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: " more" } }),
      ...m.consume({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reading first." } }),
      ...m.consume({ sessionUpdate: "tool_call", toolCallId: "t1", name: "mcp_writer_writer_read_document", status: "in_progress", kind: "other" }),
      ...m.consume({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" }),
      ...m.consume({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Staged " } }),
      ...m.consume({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "two edits." } }),
      ...m.consume({ sessionUpdate: "usage_update", used: 10 })
    ];
    expect(events.map((event) => event.kind)).toEqual(["thinking", "text", "tool", "text", "text"]);
    expect(events[2]).toEqual({ kind: "tool", tool: "writer_read_document", summary: "summary of mcp_writer_writer_read_document" });
    expect(m.reply()).toBe("Staged two edits.");
  });
});

describe("Antigravity model list", () => {
  it("reads agy models and maps the settings' display name to an id", () => {
    const models = parseAntigravityModels("Fetching available models...\ngemini-4-carbon-high\tGemini 4 Carbon (High)\ngemini-3.8-flash-low\tGemini 3.8 Flash (Low)\nnot a model line\n");
    expect(models.map((model) => model.id)).toEqual(["gemini-4-carbon-high", "gemini-3.8-flash-low"]);
    expect(parseAntigravitySettingsDefaults(JSON.stringify({ model: "Gemini 4 Carbon (High)" }), models)).toEqual({ model: "gemini-4-carbon-high", reasoning: null });
    expect(parseAntigravitySettingsDefaults("{", models)).toEqual({ model: null, reasoning: null });
  });

  it("names every provider from one table", () => {
    expect(LOCAL_AI_PROVIDERS).toContain("antigravity");
    expect(isLocalAiProvider("antigravity")).toBe(true);
    expect(isLocalAiProvider("gemini")).toBe(false);
    expect(providerName("antigravity")).toBe("Antigravity");
    expect(providerCliName("codex")).toBe("Codex CLI");
    expect(providerName("demo")).toBe("Demo provider");
  });
});

describe("an Antigravity turn over ACP (stand-in agy)", () => {
  let dir: string;
  let log: string;
  const previous = process.env.WRITER_ANTIGRAVITY_PATH;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "writer-acp-"));
    log = join(dir, "log.jsonl");
    const fake = join(dir, "agy");
    // Speaks just enough ACP: records what Writer sends, streams a reply, asks permission once.
    writeFileSync(fake, `#!/usr/bin/env node
const fs = require("node:fs");
const log = ${JSON.stringify(log)};
const record = (entry) => fs.appendFileSync(log, JSON.stringify(entry) + "\\n");
if (process.argv[2] === "models") { console.log("Fetching available models..."); console.log("gemini-4-carbon-high\\tGemini 4 Carbon (High)"); process.exit(0); }
if (process.argv[2] === "--version") { console.log("1.5.9"); process.exit(0); }
record({ argv: process.argv.slice(2) });
let buffer = "";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
let promptId = null;
const mcpCall = (toolCallId, ServerName, ToolName, Arguments) => ({ sessionUpdate: "tool_call", toolCallId, name: "call_mcp_tool", args: { Arguments, ServerName, ToolName }, status: "pending", kind: "execute", title: "MCP Tool " + ToolName, rawInput: { Arguments, ServerName, ToolName } });
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let i;
  while ((i = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    record({ id: m.id, method: m.method, params: m.params, result: m.result });
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    else if (m.method === "session/new") send({ id: m.id, result: { sessionId: "conv-1", models: { currentModelId: "gemini-4-carbon-medium", availableModels: [] } } });
    else if (m.method === "session/load") {
      update(m.params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD HISTORY" } });
      if (m.params.sessionId === "gone") send({ id: m.id, error: { code: -32000, message: "conversation not found" } });
      // An account whose plan offers only Gemini 4 Hydrogen lists just those models.
      else if (m.params.sessionId === "hydrogen-only") send({ id: m.id, result: { models: { currentModelId: "gemini-4-hydrogen-high", availableModels: [{ modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" }, { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" }] } } });
      else send({ id: m.id, result: {} });
    }
    else if (m.method === "session/set_model" && m.params.modelId === "gemini-4-unknown") send({ id: m.id, error: { code: -32602, message: "Unknown model ID: gemini-4-unknown" } });
    else if (m.method === "session/set_model" || m.method === "session/set_mode") send({ id: m.id, result: {} });
    else if (m.method === "session/cancel") send({ id: promptId, result: { stopReason: "cancelled" } });
    else if (m.method === "session/prompt") {
      promptId = m.id;
      const sid = m.params.sessionId;
      if (m.params.prompt[0].text.includes("wait")) return;
      if (m.params.prompt[0].text.includes("agy 1.5")) {
        // An MCP call as agy 1.5.28 sends it (recorded 2026-12-10): one call_mcp_tool naming the server and the tool.
        const read = mcpCall("m1", "writer", "writer_read_document", { limit: 200, offset: 2330 });
        update(sid, read);
        send({ id: 901, method: "session/request_permission", params: { sessionId: sid, toolCall: read, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
        return;
      }
      update(sid, { sessionUpdate: "tool_call", toolCallId: "c1", name: "run_command", kind: "execute", status: "pending", rawInput: { CommandLine: "rm -rf build" } });
      send({ id: 900, method: "session/request_permission", params: { sessionId: sid, toolCall: { name: "run_command", kind: "execute", rawInput: { CommandLine: "rm -rf build" } }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
    }
    else if (m.id === 901) {
      const other = mcpCall("m2", "paperclip", "search_papers", { query: "chromatin" });
      update("conv-1", other);
      send({ id: 902, method: "session/request_permission", params: { sessionId: "conv-1", toolCall: other, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
    }
    else if (m.id === 902) {
      update("conv-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Read it." } });
      send({ id: promptId, result: { stopReason: "end_turn" } });
    }
    else if (m.id === 900) {
      update("conv-1", { sessionUpdate: "tool_call", toolCallId: "c2", name: "mcp_writer_writer_stage_suggestions", kind: "other", status: "in_progress", rawInput: { suggestions: [{}, {}] } });
      update("conv-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Staged two edits." } });
      send({ id: promptId, result: { stopReason: "end_turn" } });
    }
  }
});
`);
    chmodSync(fake, 0o755);
    process.env.WRITER_ANTIGRAVITY_PATH = fake;
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.WRITER_ANTIGRAVITY_PATH; else process.env.WRITER_ANTIGRAVITY_PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  });

  const entries = () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { argv?: string[]; id?: number | string; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> });

  it("opens a session with Writer's MCP server, picks model and mode, streams the reply and declines what nobody can approve", async () => {
    const events: AgentEvent[] = [];
    const result = await runAgentTurn({
      provider: "antigravity", prompt: "Tighten the aims.", runUrl: "http://127.0.0.1:1/api/agent-run/r1", workspaceDir: dir,
      modelOptions: { model: "gemini-3.8-flash-low", reasoning: null }, toolAccess: "full", onEvent: (event) => events.push(event)
    });
    expect(result).toMatchObject({ ok: true, text: "Staged two edits.", sessionId: "conv-1", provider: "antigravity" });
    const sent = entries();
    // Full access runs as the author's own agy does: no prompt waits on nobody.
    expect(sent[0].argv).toEqual(["acp", "--dangerously-skip-permissions"]);
    const created = sent.find((entry) => entry.method === "session/new")!.params as { mcpServers: Array<{ name: string; env: Array<{ name: string; value: string }> }> };
    expect(created.mcpServers[0].name).toBe("writer");
    expect(created.mcpServers[0].env).toContainEqual({ name: "WRITER_AGENT_RUN_URL", value: "http://127.0.0.1:1/api/agent-run/r1" });
    expect(sent.find((entry) => entry.method === "session/set_model")!.params).toMatchObject({ modelId: "gemini-3.8-flash-low" });
    expect(sent.find((entry) => entry.method === "session/set_mode")!.params).toMatchObject({ modeId: "auto" });
    expect(sent.find((entry) => entry.result && "outcome" in entry.result)!.result).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(events).toContainEqual(expect.objectContaining({ kind: "status", stage: "declined" }));
    expect(events).toContainEqual({ kind: "tool", tool: "writer_stage_suggestions", summary: "staging 2 suggestions" });
  });

  it("says when the account does not offer the model, before the prompt: left out of the models the session lists, or turned down by agy", async () => {
    const base = { provider: "antigravity" as const, prompt: "Tighten the aims.", runUrl: "http://127.0.0.1:1/api/agent-run/r6", workspaceDir: dir, toolAccess: "full" as const, onEvent: () => undefined };
    const listed = runAgentTurn({ ...base, sessionId: "hydrogen-only", modelOptions: { model: "gemini-4-carbon-high", reasoning: null } });
    await expect(listed).rejects.toBeInstanceOf(AntigravityModelUnavailableError);
    await expect(listed).rejects.toThrow("The Antigravity account default does not offer gemini-4-carbon-high; it offers Gemini 4 Hydrogen (High), Gemini 4 Hydrogen (Low).");
    expect(entries().some((entry) => entry.method === "session/set_model" || entry.method === "session/prompt")).toBe(false);

    const refused = runAgentTurn({ ...base, modelOptions: { model: "gemini-4-unknown", reasoning: null } });
    await expect(refused).rejects.toBeInstanceOf(AntigravityModelUnavailableError);
    await expect(refused).rejects.toThrow("The Antigravity account default does not offer gemini-4-unknown (Unknown model ID: gemini-4-unknown).");
    expect(entries().some((entry) => entry.method === "session/prompt")).toBe(false);

    // A model the account lists is set and run as before.
    const offered = await runAgentTurn({ ...base, sessionId: "hydrogen-only", modelOptions: { model: "gemini-4-hydrogen-low", reasoning: null } });
    expect(offered.ok).toBe(true);
    expect(entries().filter((entry) => entry.method === "session/set_model").at(-1)!.params).toMatchObject({ modelId: "gemini-4-hydrogen-low" });
  });

  it("reads agy 1.5's call_mcp_tool as the MCP tool it runs: Writer's own tools are named and allowed at every level, another server's are named with their server", async () => {
    const events: AgentEvent[] = [];
    const result = await runAgentTurn({ provider: "antigravity", prompt: "agy 1.5: read the aims.", runUrl: "http://127.0.0.1:1/api/agent-run/r5", workspaceDir: dir, toolAccess: "document", onEvent: (event) => events.push(event) });
    expect(result).toMatchObject({ ok: true, text: "Read it." });
    const tools = events.filter((event) => event.kind === "tool");
    expect(tools).toEqual([
      { kind: "tool", tool: "writer_read_document", summary: "reading the document from character 2330" },
      { kind: "tool", tool: "search_papers (paperclip)", summary: "search_papers (paperclip)" }
    ]);
    // Writer's own read is allowed even at Document-only access; another server's tool is not, and the note says which.
    const answers = entries().filter((entry) => entry.result && "outcome" in entry.result);
    expect(answers.map((entry) => [entry.id, entry.result])).toEqual([
      [901, { outcome: { outcome: "selected", optionId: "allow" } }],
      [902, { outcome: { outcome: "selected", optionId: "deny" } }]
    ]);
    expect(events).toContainEqual(expect.objectContaining({ kind: "status", stage: "declined", detail: expect.stringContaining("search_papers (paperclip)") }));
    expect(events.some((event) => JSON.stringify(event).includes("call_mcp_tool"))).toBe(false);
  });

  it("resumes a conversation without replaying its history, and says when it is gone", async () => {
    const events: AgentEvent[] = [];
    const resumed = await runAgentTurn({ provider: "antigravity", prompt: "Follow up.", runUrl: "http://127.0.0.1:1/api/agent-run/r2", workspaceDir: dir, sessionId: "conv-1", toolAccess: "document", onEvent: (event) => events.push(event) });
    expect(resumed.ok).toBe(true);
    expect(events.some((event) => event.kind === "text" && event.text === "OLD HISTORY")).toBe(false);
    expect(entries()[0].argv).toEqual(["acp", "--app-data-dir", "nebula-writer"]);
    await expect(runAgentTurn({ provider: "antigravity", prompt: "Again.", runUrl: "http://127.0.0.1:1/api/agent-run/r3", workspaceDir: dir, sessionId: "gone", toolAccess: "full" })).rejects.toThrow(/session not found/);
  });

  it("cancels the turn when stopped", async () => {
    const controller = new AbortController();
    const turn = runAgentTurn({ provider: "antigravity", prompt: "Please wait.", runUrl: "http://127.0.0.1:1/api/agent-run/r4", workspaceDir: dir, toolAccess: "full", signal: controller.signal });
    // Stop once the turn is really running (a loaded machine can take a while to start the stand-in).
    const prompted = () => { try { return entries().some((entry) => entry.method === "session/prompt"); } catch { return false; } };
    for (let tries = 0; tries < 200 && !prompted(); tries++) await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    await expect(turn).rejects.toThrow(/interrupted/);
    // The stand-in logs the cancel as it reads it: wait for that rather than a fixed time.
    for (let tries = 0; tries < 40 && !entries().some((entry) => entry.method === "session/cancel"); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(entries().some((entry) => entry.method === "session/cancel")).toBe(true);
  });
});
