// @vitest-environment node
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { proposeChanges, vettingCliRunner } from "../server/ai";
import { claudeAccounts, isClaudeLimitText, resetClaudeAccounts } from "../server/claude-accounts";
import type { AiRequest } from "../src/shared";

const request: AiRequest = { provider: "claude", instruction: "Tighten the text", mode: "global", documentHtml: "", documentText: "The study will enroll participants.", selection: null };
const LIMIT = "You've hit your weekly limit · resets Nov 29 at 4pm (America/Chicago)";

const ENV_KEYS = ["WRITER_ALLOW_CLI", "WRITER_CLAUDE_PATH", "WRITER_CODEX_PATH", "WRITER_CLAUDE_ACCOUNTS", "WRITER_SENTENCE_VETTING", "WRITER_AI_ENGINE", "CLAUDE_CONFIG_DIR"];
const savedEnv: Record<string, string | undefined> = {};
let dir: string;
let log: string;
let team: string;

/**
 * A stand-in Claude: the default login (no CLAUDE_CONFIG_DIR) is out of usage,
 * the team folder answers. Agentic turns (stream-json) and one-shot checks
 * (-p --output-format json) both; every call is logged with its account.
 */
function installFakeClaude(): void {
  const fake = join(dir, "fake-claude");
  writeFileSync(fake, [
    "#!/usr/bin/env node",
    // The repo is type:module, so this extensionless script under it runs as ESM.
    "import fs from 'node:fs';",
    `const log = ${JSON.stringify(log)};`,
    `const LIMIT = ${JSON.stringify(LIMIT)};`,
    "const args = process.argv.slice(2);",
    // An API key run is billed to the key: "sk-spent" is a key whose credit is used up.
    "const account = process.env.ANTHROPIC_API_KEY ? 'key:' + process.env.ANTHROPIC_API_KEY : process.env.CLAUDE_CONFIG_DIR || 'default';",
    "const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;",
    "const limited = account === 'default' || account === 'key:sk-spent';",
    "const limitText = account === 'key:sk-spent' ? 'Your credit balance is too low to access the Anthropic API.' : LIMIT;",
    "const answer = account.startsWith('key:') ? 'Answered on the API key.' : 'Answered on the team account.';",
    "const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');",
    "if (args.includes('--input-format')) {",
    "  fs.appendFileSync(log, JSON.stringify({ kind: 'agent', account, resume }) + '\\n');",
    "  let buffer = '';",
    "  process.stdin.setEncoding('utf8');",
    "  process.stdin.on('data', (chunk) => { buffer += chunk; if (!buffer.includes('\\n')) return; buffer = '';",
    "    out({ type: 'system', subtype: 'init', session_id: limited ? 'sess-default' : 'sess-team' });",
    "    if (limited) { out({ type: 'rate_limit_event' }); out({ type: 'result', subtype: 'success', is_error: true, result: limitText, session_id: 'sess-default' }); }",
    "    else out({ type: 'result', subtype: 'success', is_error: false, result: answer, session_id: 'sess-team' });",
    "  });",
    "  process.stdin.on('end', () => process.exit(0));",
    "} else {",
    "  fs.appendFileSync(log, JSON.stringify({ kind: 'check', account }) + '\\n');",
    "  out(limited ? { type: 'result', is_error: true, result: LIMIT } : { type: 'result', is_error: false, result: 'CHECKED' });",
    "  process.exit(limited ? 1 : 0);",
    "}"
  ].join("\n"), "utf8");
  chmodSync(fake, 0o755);
  process.env.WRITER_CLAUDE_PATH = fake;
}

const calls = (): Array<{ kind: string; account: string; resume?: string | null }> => {
  try {
    return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
};

beforeEach(() => {
  dir = mkdtempSync(join(process.cwd(), ".writer-claude-accounts-"));
  log = join(dir, "calls.jsonl");
  team = join(dir, ".claude_team");
  mkdirSync(team);
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.WRITER_AI_ENGINE;
  process.env.WRITER_ALLOW_CLI = "1";
  process.env.WRITER_SENTENCE_VETTING = "off";
  process.env.WRITER_CODEX_PATH = join(dir, "no-codex");
  installFakeClaude();
  resetClaudeAccounts();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
  }
  resetClaudeAccounts();
});

describe("Claude accounts (WRITER_CLAUDE_ACCOUNTS)", () => {
  it("reads the accounts in order, with the default login and named folders", () => {
    expect(claudeAccounts({})).toEqual([{ dir: null, label: "default" }]);
    expect(claudeAccounts({ WRITER_CLAUDE_ACCOUNTS: "default, ~/.claude_team, default" }, "/Users/me")).toEqual([
      { dir: null, label: "default" },
      { dir: "/Users/me/.claude_team", label: "claude_team" }
    ]);
  });

  it("knows Claude's out-of-usage wording", () => {
    expect(isClaudeLimitText(LIMIT)).toBe(true);
    expect(isClaudeLimitText("You've reached your Fable limit. Run /usage-credits to continue")).toBe(true);
    expect(isClaudeLimitText("You've hit your 5-hour limit · resets 6:50pm")).toBe(true);
    expect(isClaudeLimitText("Not logged in · Please run /login")).toBe(false);
  });

  it("with no accounts configured, a run out of usage says so, as before", async () => {
    const response = await proposeChanges(request);
    expect(response.message).toMatch(/could not complete this request/);
    expect(response.message).toContain("hit your weekly limit");
    expect(calls().map((call) => call.account)).toEqual(["default"]);
  });

  it("goes on with the next account when the default one is out of usage, and says which ran it", async () => {
    process.env.WRITER_CLAUDE_ACCOUNTS = `default,${team}`;
    const response = await proposeChanges(request);
    expect(response.message).toContain("Answered on the team account.");
    expect(response.claudeAccount).toBe("claude_team");
    expect(response.activity?.at(-1)?.summary).toBe("Ran on the Claude account claude_team (default is at the usage limit).");
    expect(response.agentSessionId).toBe("sess-team");
    expect(calls().map((call) => call.account)).toEqual(["default", team]);

    // The follow-up resumes the session on the account that holds it, and skips the one at its limit.
    const followUp = await proposeChanges({ ...request, instruction: "Continue", agentSessionId: "sess-team" });
    expect(followUp.message).toContain("Answered on the team account.");
    expect(calls().slice(2)).toEqual([{ kind: "agent", account: team, resume: "sess-team" }]);
  }, 30_000);

  it("runs on an API key (its Console organization's credit) when one is listed, and goes on when its credit is used up", async () => {
    const key = join(dir, "team-api-key");
    writeFileSync(key, "sk-team\n", { mode: 0o600 });
    process.env.WRITER_CLAUDE_ACCOUNTS = `key:${key},default,${team}`;
    const response = await proposeChanges(request);
    expect(response.message).toContain("Answered on the API key.");
    expect(response.claudeAccount).toBe("API key team-api-key");
    expect(response.activity?.at(-1)?.summary).toBe("Ran on the Claude account API key team-api-key.");
    expect(calls().map((call) => call.account)).toEqual(["key:sk-team"]);
    expect(JSON.stringify(response)).not.toContain("sk-team");

    resetClaudeAccounts();
    writeFileSync(key, "sk-spent\n");
    const spent = await proposeChanges(request);
    expect(spent.message).toContain("Answered on the team account.");
    expect(spent.activity?.at(-1)?.summary).toBe("Ran on the Claude account claude_team (API key team-api-key, default are at the usage limit).");
    expect(calls().slice(1).map((call) => call.account)).toEqual(["key:sk-spent", "default", team]);
  }, 30_000);

  it("says plainly when the API key file cannot be read", async () => {
    process.env.WRITER_CLAUDE_ACCOUNTS = `key:${join(dir, "missing-key")}`;
    const response = await proposeChanges(request);
    expect(response.message).toContain("API key file");
    expect(calls()).toEqual([]);
  });

  it("a sentence check that finds its account out of usage runs on the next one", async () => {
    process.env.WRITER_CLAUDE_ACCOUNTS = `default,${team}`;
    const runner = vettingCliRunner("antigravity");
    expect(runner).not.toBeNull();
    expect(await runner!("Is this sentence supported?", "You check sentences.", null, undefined)).toBe("CHECKED");
    expect(calls().map((call) => call.account)).toEqual(["default", team]);
    // The next check goes straight to the account with room.
    expect(await runner!("And this one?", "You check sentences.", null, undefined)).toBe("CHECKED");
    expect(calls().slice(2).map((call) => call.account)).toEqual([team]);
  }, 30_000);
});
