// @vitest-environment node
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { proposeChanges, vettingCliRunner } from "../server/ai";
import { carryClaudeSession, claudeAccounts, claudeRunOrder, isClaudeLimitText, isClaudeSignedOutText, noteClaudeLimit, resetClaudeAccounts } from "../server/claude-accounts";
import type { AiRequest } from "../src/shared";

const request: AiRequest = { provider: "claude", instruction: "Tighten the text", mode: "global", documentHtml: "", documentText: "The study will enroll participants.", selection: null };
const LIMIT = "You've hit your weekly limit · resets Nov 29 at 4pm (America/Chicago)";

const ENV_KEYS = ["WRITER_ALLOW_CLI", "WRITER_CLAUDE_PATH", "WRITER_CODEX_PATH", "WRITER_CLAUDE_ACCOUNTS", "WRITER_SENTENCE_VETTING", "WRITER_AI_ENGINE", "CLAUDE_CONFIG_DIR", "WRITER_CLAUDE_CONFIG_DIR", "WRITER_HOP_HOME", "FAKE_LIMITED", "FAKE_SIGNED_OUT", "FAKE_DEFAULT_DIR"];
const savedEnv: Record<string, string | undefined> = {};
let dir: string;
let log: string;
let team: string;

/**
 * A stand-in Claude: the default login (no CLAUDE_CONFIG_DIR) is out of usage,
 * the team folder answers, and a folder in FAKE_SIGNED_OUT has no login. Agentic turns (stream-json) and one-shot checks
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
    "const config = process.env.CLAUDE_CONFIG_DIR && process.env.CLAUDE_CONFIG_DIR !== process.env.FAKE_DEFAULT_DIR ? process.env.CLAUDE_CONFIG_DIR : 'default';",
    "const account = process.env.ANTHROPIC_API_KEY ? 'key:' + process.env.ANTHROPIC_API_KEY : config;",
    "const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;",
    "const signedOut = (process.env.FAKE_SIGNED_OUT ?? '').split(',').includes(account);",
    "const limited = signedOut || (process.env.FAKE_LIMITED ?? 'default,key:sk-spent').split(',').includes(account);",
    "const limitText = signedOut ? 'Not logged in · Please run /login' : account === 'key:sk-spent' ? 'Your credit balance is too low to access the Anthropic API.' : LIMIT;",
    "const answer = account.startsWith('key:') ? 'Answered on the API key.' : account === 'default' ? 'Answered on the default login.' : 'Answered on the team account.';",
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
    "  out(limited ? { type: 'result', is_error: true, result: limitText } : { type: 'result', is_error: false, result: 'CHECKED' });",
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
    expect(claudeAccounts({ WRITER_HOP_HOME: "off" })).toEqual([{ dir: null, label: "default" }]);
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
    expect(isClaudeSignedOutText("Not logged in · Please run /login")).toBe(true);
    expect(isClaudeSignedOutText(LIMIT)).toBe(false);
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

  it("passes a run on from an account Claude Code is not signed in to, and when the accounts run out answers with the limit, not the missing login", async () => {
    const science = join(dir, ".claude-science");
    mkdirSync(science);
    process.env.WRITER_CLAUDE_ACCOUNTS = `default,${science},${team}`;
    process.env.FAKE_SIGNED_OUT = science;
    const ran = await proposeChanges(request);
    expect(ran.message).toContain("Answered on the team account.");
    expect(ran.activity?.at(-1)?.summary).toBe("Ran on the Claude account claude_team (default is at the usage limit; Claude Code is not signed in to claude-science).");
    expect(calls().map((call) => call.account)).toEqual(["default", science, team]);
    // The next run skips both.
    await proposeChanges(request);
    expect(calls().slice(3).map((call) => call.account)).toEqual([team]);

    // Every account with a login at its limit, the last one tried with none: the answer is the limit.
    resetClaudeAccounts();
    writeFileSync(log, "");
    process.env.WRITER_CLAUDE_ACCOUNTS = `default,${team},${science}`;
    process.env.FAKE_LIMITED = `default,${team}`;
    const spent = await proposeChanges(request);
    expect(spent.message).toMatch(/could not complete this request: You've hit your weekly limit/);
    expect(spent.message).not.toMatch(/logged in|\/login/i);
    expect(calls().map((call) => call.account)).toEqual(["default", team, science]);
  }, 30_000);

  it("with the accounts hop reads at their limit for the model and the one left not signed in, asks the first anyway and says which has room first", async () => {
    const home = join(dir, "home");
    const now = Date.now();
    const fable = (hours: number) => ({ label: "Fable week", percent: 100, resetsAt: now + hours * 3_600_000, model: "Fable", models: null });
    const hop = makeHop(home, { default: [fable(72)], claude_a: [fable(20)] });
    const science = join(home, ".claude-science");
    mkdirSync(science);
    const readings = JSON.parse(readFileSync(join(hop, "usage-readings.json"), "utf8")) as Record<string, unknown>;
    // hop has no reading for a folder Claude Code is not signed in to.
    writeFileSync(join(hop, "usage-readings.json"), JSON.stringify({ ...readings, [`claude:${science}`]: { at: now, usage: { available: false } } }));
    process.env.WRITER_HOP_HOME = hop;
    process.env.CLAUDE_CONFIG_DIR = join(home, ".claude");
    process.env.FAKE_DEFAULT_DIR = join(home, ".claude");
    process.env.FAKE_LIMITED = `default,${join(home, ".claude_a")}`;
    process.env.FAKE_SIGNED_OUT = science;

    const response = await proposeChanges({ ...request, modelOptions: { model: "claude-fable-5-2", reasoning: null } });

    expect(calls().map((call) => call.account)).toEqual([science, "default"]);
    expect(response.message).toMatch(/could not complete this request: You've hit your weekly limit/);
    expect(response.message).not.toMatch(/logged in|\/login/i);
    expect(response.message).toMatch(/Every Claude account is at its limit for this model; claude_a has room again first, .+\.$/);
    expect(response.activity?.at(-1)?.summary).toMatch(/^Ran on the Claude account default \(Claude Code is not signed in to claude-science; claude_a is at its usage limit until .+\)\.$/);
  }, 30_000);

  it("a sentence check passes over an account Claude Code is not signed in to", async () => {
    const science = join(dir, ".claude-science");
    mkdirSync(science);
    process.env.WRITER_CLAUDE_ACCOUNTS = `${science},${team}`;
    process.env.FAKE_SIGNED_OUT = science;
    const runner = vettingCliRunner("antigravity");
    expect(await runner!("Is this sentence supported?", "You check sentences.", null, undefined)).toBe("CHECKED");
    expect(calls().map((call) => call.account)).toEqual([science, team]);
  }, 30_000);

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

  it("are, unset, the default login and the Claude accounts hop tracks, less those left out of its rotation", () => {
    const home = join(dir, "home");
    const hop = makeHop(home, { default: [], claude_a: [], claude_b: [], claude_off: [] }, { excluded: [join(home, ".claude_off")] });
    expect(claudeAccounts({ WRITER_HOP_HOME: hop }, home).map((account) => account.label)).toEqual(["default", "claude_a", "claude_b"]);
    expect(claudeAccounts({ WRITER_HOP_HOME: hop, WRITER_CLAUDE_ACCOUNTS: "key:~/k,hop" }, home).map((account) => account.label)).toEqual(["API key k", "default", "claude_a", "claude_b"]);
    expect(claudeAccounts({ WRITER_HOP_HOME: hop, WRITER_CLAUDE_ACCOUNTS: "default" }, home).map((account) => account.label)).toEqual(["default"]);
  });

  it("skip an account hop reads at its limit for the run's model, and go to the one with the most room", () => {
    const home = join(dir, "home");
    const now = Date.UTC(2026, 10, 30, 18);
    const week = (percent: number) => ({ label: "Week", percent, resetsAt: now + 86_400_000, model: null, models: null });
    const fable = (percent: number) => ({ label: "Fable week", percent, resetsAt: now + 7_200_000, model: "Fable", models: null });
    const hop = makeHop(home, { default: [week(20), fable(100)], claude_a: [week(70), fable(40)], claude_b: [week(30), fable(50)] }, {}, now);
    const env = { WRITER_HOP_HOME: hop };

    const onFable = claudeRunOrder("claude-fable-5-2", env, now, home);
    expect(onFable.order.map((account) => account.label)).toEqual(["claude_b", "claude_a"]);
    expect(onFable.waiting).toEqual([{ account: { dir: null, label: "default" }, until: now + 7_200_000 }]);
    // Opus is not held to the Fable meter: the default login has room for it.
    expect(claudeRunOrder("claude-opus-5-5", env, now, home).order.map((account) => account.label)).toEqual(["default", "claude_b", "claude_a"]);
    noteClaudeLimit({ dir: null, label: "default" }, now);
    expect(claudeRunOrder("claude-opus-5-5", env, now, home).order.map((account) => account.label)).toEqual(["claude_b", "claude_a"]);
  });

  it("carry a session's transcript, as last written, to the account it moves to", () => {
    const home = join(dir, "home");
    const env = { WRITER_HOP_HOME: "off", WRITER_CLAUDE_ACCOUNTS: `default,${team}`, CLAUDE_CONFIG_DIR: join(home, ".claude"), WRITER_CLAUDE_CONFIG_DIR: join(home, "writer-claude") };
    const project = join(team, "projects", "-ws");
    mkdirSync(join(project, "sess-1", "subagents"), { recursive: true });
    writeFileSync(join(project, "sess-1.jsonl"), "turn 1\nturn 2\n");
    writeFileSync(join(project, "sess-1", "subagents", "agent-a.jsonl"), "sub\n");
    mkdirSync(join(home, ".claude", "projects", "-ws"), { recursive: true });
    writeFileSync(join(home, ".claude", "projects", "-ws", "sess-1.jsonl"), "turn 1\n");

    expect(carryClaudeSession("sess-1", { dir: null, label: "default" }, env, home)).toBe(true);
    expect(readFileSync(join(home, ".claude", "projects", "-ws", "sess-1.jsonl"), "utf8")).toBe("turn 1\nturn 2\n");
    expect(readFileSync(join(home, ".claude", "projects", "-ws", "sess-1", "subagents", "agent-a.jsonl"), "utf8")).toBe("sub\n");
    // Already there as last written: nothing to copy; an unknown session: nothing found.
    expect(carryClaudeSession("sess-1", { dir: team, label: "claude_team" }, env, home)).toBe(true);
    expect(carryClaudeSession("sess-unknown", { dir: team, label: "claude_team" }, env, home)).toBe(false);
  });

  it("resumes a conversation that ran on another account on the default login once it has room, with its transcript", async () => {
    const home = join(dir, "home");
    process.env.CLAUDE_CONFIG_DIR = join(home, ".claude");
    process.env.FAKE_DEFAULT_DIR = join(home, ".claude");
    process.env.WRITER_CLAUDE_CONFIG_DIR = join(home, "writer-claude");
    process.env.WRITER_CLAUDE_ACCOUNTS = `default,${team}`;
    process.env.FAKE_LIMITED = "";
    mkdirSync(join(team, "projects", "-ws"), { recursive: true });
    writeFileSync(join(team, "projects", "-ws", "sess-team.jsonl"), "the conversation so far\n");

    const response = await proposeChanges({ ...request, agentSessionId: "sess-team" });

    expect(response.message).toContain("Answered on the default login.");
    expect(calls()).toEqual([{ kind: "agent", account: "default", resume: "sess-team" }]);
    expect(readFileSync(join(home, ".claude", "projects", "-ws", "sess-team.jsonl"), "utf8")).toBe("the conversation so far\n");
  }, 30_000);
});

/** hop's files for these Claude accounts (folder name → meters), under a home of their own. */
function makeHop(home: string, accounts: Record<string, unknown[]>, settings: Record<string, unknown> = {}, at: number = Date.now()): string {
  const hop = join(home, ".hop2");
  mkdirSync(hop, { recursive: true });
  const readings: Record<string, unknown> = {};
  for (const [name, meters] of Object.entries(accounts)) {
    const folder = join(home, name === "default" ? ".claude" : `.${name}`);
    mkdirSync(folder, { recursive: true });
    readings[`claude:${folder}`] = { at, usage: { plan: "max", available: true, meters } };
  }
  writeFileSync(join(hop, "usage-readings.json"), JSON.stringify(readings));
  writeFileSync(join(hop, "accounts.json"), JSON.stringify({ autoSwitch: true, excluded: [], spendFirst: [], actions: [], ...settings }));
  return hop;
}
