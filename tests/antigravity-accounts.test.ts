// @vitest-environment node
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { proposeChanges } from "../server/ai";
import { ANTIGRAVITY_MODEL_RECHECK_MS, AntigravityModelUnavailableError, antigravityAccounts, antigravityLaunch, antigravityLimitText, antigravityRunOrder, noteAntigravityLimit, onAntigravityAccounts, resetAntigravityAccounts, resetDelayMs, type AntigravityAccount } from "../server/antigravity-accounts";
import type { AiRequest } from "../src/shared";

const QUOTA_NOTICE = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 68h48m10s.";
const ENV_KEYS = ["WRITER_ALLOW_CLI", "WRITER_ANTIGRAVITY_PATH", "WRITER_SENTENCE_VETTING", "WRITER_ANTIGRAVITY_ACCOUNTS", "WRITER_HOP_HOME"];
const savedEnv: Record<string, string | undefined> = {};
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(process.cwd(), ".writer-agy-accounts-"));
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  resetAntigravityAccounts();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
  }
  resetAntigravityAccounts();
});

const NOW = Date.UTC(2026, 10, 30, 18, 0, 0);
const meter = (label: string, percent: number, resetsAt: number | null, models: string[] | null = null) => ({ label, percent, resetsAt, model: null, models });

/** A home with hop's files and Antigravity account folders a, b and c (c left out of hop's rotation). */
function hopHome(readings: Record<string, unknown>, settings: Record<string, unknown> = {}) {
  const home = join(dir, "home");
  const hop = join(home, ".hop2");
  mkdirSync(hop, { recursive: true });
  for (const name of ["a", "b", "c"]) {
    mkdirSync(join(home, `.gemini_${name}`), { recursive: true });
    writeFileSync(join(home, `.gemini_${name}`, ".hop-agy-account"), "{}\n");
  }
  mkdirSync(join(home, ".gemini_plain"), { recursive: true });
  const keyed = Object.fromEntries(Object.entries(readings).map(([name, usage]) => [`antigravity:${name === "default" ? join(home, ".gemini") : join(home, `.gemini_${name}`)}`, { at: NOW - 60_000, usage }]));
  writeFileSync(join(hop, "usage-readings.json"), JSON.stringify({ "claude:/x/.claude": { at: NOW, usage: { meters: [] } }, ...keyed }));
  writeFileSync(join(hop, "accounts.json"), JSON.stringify({ autoSwitch: true, excluded: [join(home, ".gemini_c")], spendFirst: [], actions: [], ...settings }));
  return { home, env: { WRITER_HOP_HOME: hop } as NodeJS.ProcessEnv };
}

describe("Writer's Antigravity accounts", () => {
  it("are the default login and the account folders hop tracks, less those left out of its rotation", () => {
    const { home, env } = hopHome({ a: { meters: [] }, b: { meters: [] }, c: { meters: [] }, plain: { meters: [] } });

    expect(antigravityAccounts(env, home).map((account) => account.label)).toEqual(["default", "a", "b"]);
    expect(antigravityAccounts({ WRITER_HOP_HOME: "off" }, home).map((account) => account.label)).toEqual(["default"]);
    expect(antigravityAccounts({ ...env, WRITER_ANTIGRAVITY_ACCOUNTS: "default" }, home).map((account) => account.label)).toEqual(["default"]);
    expect(antigravityAccounts({ WRITER_ANTIGRAVITY_ACCOUNTS: "~/.gemini_b, default" }, home)).toEqual([{ dir: join(home, ".gemini_b"), label: "b" }, { dir: null, label: "default" }]);
  });

  it("start on the default login, and past its quota go to the account with the most room for the model", () => {
    const gemini = ["Gemini 4 Carbon", "Gemini 4 Neon"];
    const { home, env } = hopHome({
      a: { meters: [meter("Gemini week", 99.7, NOW + 86_400_000, gemini), meter("Claude and GPT week", 10, NOW + 86_400_000, ["Claude Opus 5.5"])] },
      b: { meters: [meter("Gemini week", 45, NOW + 86_400_000, gemini), meter("Gemini 5-hour", 30, NOW + 3_600_000, gemini)] },
      c: { meters: [] }
    });

    expect(antigravityRunOrder("Gemini 4 Carbon (High)", "full", env, NOW, home).order.map((account) => account.label)).toEqual(["default", "b", "a"]);
    noteAntigravityLimit({ dir: null, label: "default" }, QUOTA_NOTICE, NOW);
    const { order, waiting } = antigravityRunOrder("Gemini 4 Carbon (High)", "full", env, NOW, home);
    expect(order.map((account) => account.label)).toEqual(["b", "a"]);
    expect(waiting).toEqual([{ account: { dir: null, label: "default" }, until: NOW + resetDelayMs(QUOTA_NOTICE)! }]);
    // Only the meters that limit the model count: a's full Gemini week leaves it 90 points for Claude.
    expect(antigravityRunOrder("Claude Opus 5.5", "full", env, NOW, home).order.map((account) => account.label)).toEqual(["b", "a"]);
    expect(antigravityRunOrder("Claude Opus 5.5", "full", env, NOW, home).waiting.map((entry) => entry.account.label)).toEqual(["default"]);
  });

  it("skip an account hop reads at its limit, use one marked to be used up first before more room, and switch only with full tool access", () => {
    const { home, env } = hopHome({
      a: { meters: [meter("Gemini week", 100, NOW + 3_600_000)] },
      b: { meters: [meter("Gemini week", 10, NOW + 86_400_000)] },
      default: { meters: [meter("Gemini week", 50, NOW - 1_000)] }
    }, { spendFirst: [] });

    const { order, waiting } = antigravityRunOrder(null, "full", env, NOW, home);
    expect(order.map((account) => account.label)).toEqual(["default", "b"]);
    expect(waiting.map((entry) => [entry.account.label, entry.until])).toEqual([["a", NOW + 3_600_000]]);
    expect(antigravityRunOrder(null, "document", env, NOW, home).order.map((account) => account.label)).toEqual(["default"]);

    const marked = hopHome({ a: { meters: [meter("Gemini week", 80, NOW + 3_600_000)] }, b: { meters: [meter("Gemini week", 10, NOW + 3_600_000)] } }, { spendFirst: [join(dir, "home", ".gemini_a")] });
    noteAntigravityLimit({ dir: null, label: "default" }, QUOTA_NOTICE, NOW);
    expect(antigravityRunOrder(null, "full", marked.env, NOW, marked.home).order.map((account) => account.label)).toEqual(["a", "b"]);
  });

  it("go on with the next account when one does not offer the model, skip it for that model for a while, and say so when no account can run it", async () => {
    const env = { WRITER_ANTIGRAVITY_ACCOUNTS: "default,/x/.gemini_h,/x/.gemini_full", WRITER_HOP_HOME: "off" } as NodeJS.ProcessEnv;
    const notes: string[] = [];
    const tried: string[] = [];
    let model = "gemini-4-carbon-high";
    // The default login is out of quota; h's plan offers only Gemini 4 Hydrogen (as agy says when the session opens).
    const attempt = async (account: AntigravityAccount, sessionId: string | null) => {
      tried.push(`${account.label} ${sessionId}`);
      if (account.label === "default") return { text: QUOTA_NOTICE, sessionId };
      if (account.label === "h" && !model.startsWith("gemini-4-hydrogen")) throw new AntigravityModelUnavailableError(model, account, ["Gemini 4 Hydrogen (High)"]);
      return { text: `Answer from ${account.label}`, sessionId };
    };
    const run = (accounts: NodeJS.ProcessEnv = env) => onAntigravityAccounts({ model, toolAccess: "full", canSwitch: () => true, onNote: (note) => notes.push(note), env: accounts, home: dir }, attempt, "conv-1");

    const first = await run();
    expect(first.result.text).toBe("Answer from full");
    expect(tried).toEqual(["default conv-1", "h conv-1", "full conv-1"]);
    expect(notes.at(-1)).toMatch(/^Running on the Antigravity account full \(default is at its quota until .+; h does not offer gemini-4-carbon-high\)\.$/);

    // The next run goes straight past h for that model, and still to h for one it offers.
    tried.length = 0;
    await run();
    expect(tried).toEqual(["full conv-1"]);
    expect(antigravityRunOrder(model, "full", env, Date.now(), dir).lacking.map((account) => account.label)).toEqual(["h"]);
    expect(antigravityRunOrder(model, "full", env, Date.now() + ANTIGRAVITY_MODEL_RECHECK_MS + 1_000, dir).lacking).toEqual([]);
    model = "gemini-4-hydrogen-high";
    tried.length = 0;
    expect((await run()).result.text).toBe("Answer from h");
    expect(tried).toEqual(["h conv-1"]);

    // With no other account that can run it, the answer says why.
    resetAntigravityAccounts();
    model = "gemini-4-carbon-high";
    const short = { WRITER_ANTIGRAVITY_ACCOUNTS: "default,/x/.gemini_h", WRITER_HOP_HOME: "off" } as NodeJS.ProcessEnv;
    await expect(run(short)).rejects.toThrow(/^The Antigravity account h does not offer gemini-4-carbon-high; it offers Gemini 4 Hydrogen \(High\)\. No other Antigravity account can run it now: default is at its quota until .+\.$/);
    notes.length = 0;
    await run(short);
    expect(notes[0]).toMatch(/^No Antigravity account can run gemini-4-carbon-high now: default is at its quota until .+; h does not offer gemini-4-carbon-high\.$/);
  });

  it("read agy's quota notice and its reset time, not a long reply that mentions a quota", () => {
    expect(antigravityLimitText(QUOTA_NOTICE)).toBe(true);
    expect(antigravityLimitText("RESOURCE_EXHAUSTED (code 429): Individual quota reached")).toBe(true);
    expect(antigravityLimitText(`The enrollment quota reached its cap in year two. ${"Detail. ".repeat(100)}`)).toBe(false);
    expect(resetDelayMs(QUOTA_NOTICE)).toBe(((68 * 60 + 48) * 60 + 10) * 1000);
    expect(resetDelayMs("Resets in 5m")).toBe(300_000);
    expect(resetDelayMs("no time here")).toBeNull();
  });

  it("run an account folder the way hop does: its own folder, kept from the keychain", () => {
    expect(antigravityLaunch(null, "/bin/agy")).toEqual({ file: "/bin/agy", args: [] });
    const launch = antigravityLaunch({ dir: "/Users/x/.gemini_b", label: "b" }, "/bin/agy");
    expect(launch.file).toBe("/usr/bin/sandbox-exec");
    expect(launch.args.slice(2)).toEqual(["/bin/agy", "--gemini_dir", "/Users/x/.gemini_b"]);
    expect(launch.args[1]).toContain('(deny process-exec (literal "/usr/bin/security"))');
  });

  it.skipIf(!existsSync("/usr/bin/sandbox-exec"))("carry a run whose account is out of quota on to the next account, in the same conversation", async () => {
    const accountDir = join(dir, ".gemini_b");
    mkdirSync(accountDir);
    const log = join(dir, "calls.log");
    const fake = join(dir, "agy");
    // Speaks enough ACP for one turn. The default login answers with agy's quota notice; an account folder answers.
    writeFileSync(fake, `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const at = process.argv.indexOf("--gemini_dir");
const account = at >= 0 ? process.argv[at + 1] : null;
let buffer = "";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let i;
  while ((i = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    else if (m.method === "session/load") { fs.appendFileSync(${JSON.stringify(log)}, (account || "default") + " loads " + m.params.sessionId + "\\n"); send({ id: m.id, result: {} }); }
    else if (m.method === "session/new") { fs.appendFileSync(${JSON.stringify(log)}, (account || "default") + " opens conv-new\\n"); send({ id: m.id, result: { sessionId: "conv-new" } }); }
    else if (m.method && m.method.startsWith("session/set_")) send({ id: m.id, result: {} });
    else if (m.method === "session/prompt") {
      const text = account ? "Answer from " + path.basename(account) : ${JSON.stringify(QUOTA_NOTICE)};
      send({ method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
      send({ id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
`, "utf8");
    chmodSync(fake, 0o755);
    process.env.WRITER_ALLOW_CLI = "1";
    process.env.WRITER_ANTIGRAVITY_PATH = fake;
    process.env.WRITER_SENTENCE_VETTING = "off";
    process.env.WRITER_ANTIGRAVITY_ACCOUNTS = `default,${accountDir}`;
    const request: AiRequest = { provider: "antigravity", instruction: "Tighten the aims", mode: "global", documentHtml: "", documentText: "The study will enroll participants.", selection: null, toolAccess: "full", agentSessionId: "conv-1" };

    const first = await proposeChanges(request);

    expect(first.message).toBe("Answer from .gemini_b");
    expect(first.agentSessionId).toBe("conv-1");
    expect(first.activity?.map((entry) => entry.summary)).toContainEqual(expect.stringMatching(/^Running on the Antigravity account b \(default is at its quota until .+\)\.$/));
    // The next run goes straight to the account with room.
    const second = await proposeChanges(request);
    expect(second.message).toBe("Answer from .gemini_b");
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["default loads conv-1", `${accountDir} loads conv-1`, `${accountDir} loads conv-1`]);

    // A new chat whose first account is out of quota goes on in the conversation that account opened.
    resetAntigravityAccounts();
    writeFileSync(log, "");
    const fresh = await proposeChanges({ ...request, agentSessionId: null });
    expect(fresh.message).toBe("Answer from .gemini_b");
    expect(fresh.agentSessionId).toBe("conv-new");
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["default opens conv-new", `${accountDir} loads conv-new`]);
  }, 30_000);
});
