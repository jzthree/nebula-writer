import { AsyncLocalStorage } from "node:async_hooks";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { resolveWriterCliHome } from "./cli-home";
import { blockedFor, hopAccounts } from "./hop-accounts";

/**
 * Several Claude logins for Writer's Claude runs. A run starts on the first
 * with room, and when Claude says that one is out of usage, goes on with the
 * next, in the same conversation: the session's transcript is copied to the
 * account it moves to (the way hop moves its own sessions), so Claude still
 * has the conversation there.
 *
 * The accounts: WRITER_CLAUDE_ACCOUNTS when set, comma separated — `default`
 * is the login Claude Code uses with no CLAUDE_CONFIG_DIR (~/.claude);
 * `key:<file>` runs Claude Code on the Anthropic API key in that file
 * (ANTHROPIC_API_KEY), which bills the key's Console organization, and so
 * its API credit (e.g. a Team plan's monthly Agent SDK / `claude -p` credit),
 * not a plan's usage limits; `hop` is every Claude account hop tracks
 * (hop-accounts.ts) less those left out of its rotation; anything else is a
 * Claude config folder signed in to its own account (CLAUDE_CONFIG_DIR).
 * Unset, it is `default,hop`: the default login, then hop's accounts — or
 * the default login alone without hop, as before. The key is read when a run
 * starts and is never logged or shown; keep its file private (chmod 600).
 *
 * Order: the first account listed while it has room; then accounts marked in
 * hop to be used up first; then the most room for the run's model by hop's
 * latest reading; then accounts with no reading (an API key), as listed. An
 * account at its limit — by hop's reading, or because it just stopped a run —
 * is skipped until it has room again. An account Claude Code is not signed in
 * to ("Not logged in · Please run /login") passes the run on the same way,
 * and is skipped for a while.
 */

export interface ClaudeAccount {
  /** CLAUDE_CONFIG_DIR, or null for the default login (and for an API key). */
  dir: string | null;
  /** A file holding an Anthropic API key to run on instead of a login. */
  keyFile?: string;
  /** Short name for the pane and the logs: "default", or the folder's name. */
  label: string;
}

const DEFAULT_ACCOUNT: ClaudeAccount = { dir: null, label: "default" };

/** How long an account that stopped at its limit is skipped when hop has no reading that says until when. */
export const CLAUDE_LIMIT_COOLDOWN_MS = 30 * 60_000;

const limitedUntil = new Map<string, number>();
const signedOutUntil = new Map<string, number>();
const scope = new AsyncLocalStorage<ClaudeAccount>();

function keyOf(account: ClaudeAccount): string {
  return account.keyFile ? `key:${account.keyFile}` : account.dir ?? "default";
}

function expandHome(path: string, home: string): string {
  return resolve(path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path);
}

/** The folder of the default login, which runs with no CLAUDE_CONFIG_DIR. */
function defaultDir(env: NodeJS.ProcessEnv, home: string): string {
  return resolve(env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude"));
}

function folderAccount(dir: string, env: NodeJS.ProcessEnv, home: string): ClaudeAccount {
  return dir === defaultDir(env, home) ? DEFAULT_ACCOUNT : { dir, label: basename(dir).replace(/^\./, "") || dir };
}

export function claudeAccounts(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): ClaudeAccount[] {
  const raw = env.WRITER_CLAUDE_ACCOUNTS?.trim() || "default,hop";
  const accounts: ClaudeAccount[] = [];
  const add = (account: ClaudeAccount) => {
    if (!accounts.some((existing) => keyOf(existing) === keyOf(account))) accounts.push(account);
  };
  for (const entry of raw.split(",").map((part) => part.trim()).filter(Boolean)) {
    if (/^default$/i.test(entry)) {
      add(DEFAULT_ACCOUNT);
    } else if (/^hop$/i.test(entry)) {
      for (const account of hopAccounts("claude", env, home)) {
        if (!account.excluded && existsSync(account.dir)) add(folderAccount(resolve(account.dir), env, home));
      }
    } else if (/^key:/i.test(entry)) {
      const keyFile = expandHome(entry.slice(4).trim(), home);
      add({ dir: null, keyFile, label: `API key ${basename(keyFile)}` });
    } else {
      add(folderAccount(expandHome(entry, home), env, home));
    }
  }
  return accounts.length ? accounts : [DEFAULT_ACCOUNT];
}

/** Claude's own words when an account is out of usage ("You've hit your weekly limit", "You've reached your Fable limit", …). */
export function isClaudeLimitText(text: string): boolean {
  return /\b(hit|reached) your [\w\s-]{0,40}limit\b|\busage limit\b|\bout of (usage )?credits?\b|\bcredit balance is too low\b/i.test(text);
}

export function noteClaudeLimit(account: ClaudeAccount, now: number = Date.now()): void {
  limitedUntil.set(keyOf(account), now + CLAUDE_LIMIT_COOLDOWN_MS);
}

/** Claude Code's words when the account it runs as has no login ("Not logged in · Please run /login"). */
export function isClaudeSignedOutText(text: string): boolean {
  return /\bNot logged in\b|\bPlease run \/login\b/i.test(text);
}

/** Claude Code said it is not signed in to this account: skip it for a while (it may be signed in meanwhile). */
export function noteClaudeSignedOut(account: ClaudeAccount, now: number = Date.now()): void {
  signedOutUntil.set(keyOf(account), now + CLAUDE_LIMIT_COOLDOWN_MS);
}

export interface ClaudeWaiting {
  account: ClaudeAccount;
  /** When it has room again (null: unknown). */
  until: number | null;
  /** Left out because Claude Code is not signed in to it, not for its limit. */
  signedOut?: boolean;
}

/**
 * The accounts a run may use, in the order to try them, with those at their
 * limit (or not signed in) left out; `waiting` says until when each left out
 * is (null: unknown).
 */
export function claudeRunOrder(model: string | null, env: NodeJS.ProcessEnv = process.env, now: number = Date.now(), home: string = homedir()): { order: ClaudeAccount[]; waiting: ClaudeWaiting[] } {
  const readings = new Map(hopAccounts("claude", env, home).map((account) => [resolve(account.dir), account]));
  const order: Array<{ account: ClaudeAccount; rank: number; headroom: number; index: number }> = [];
  const waiting: ClaudeWaiting[] = [];
  claudeAccounts(env, home).forEach((account, index) => {
    if ((signedOutUntil.get(keyOf(account)) ?? 0) > now) {
      waiting.push({ account, until: null, signedOut: true });
      return;
    }
    // An API key has no reading: its credit is known only by running on it.
    const reading = account.keyFile ? undefined : readings.get(account.dir ?? defaultDir(env, home));
    const state = blockedFor(reading?.usage ?? null, model, now);
    const noted = limitedUntil.get(keyOf(account)) ?? 0;
    if (noted > now || state.blocked) {
      waiting.push({ account, until: state.blocked ? state.until : null });
      return;
    }
    const rank = index === 0 ? 0 : reading?.spendFirst ? 1 : state.unknown ? 3 : 2;
    order.push({ account, rank, headroom: state.headroom ?? 0, index });
  });
  order.sort((a, b) => a.rank - b.rank || (a.rank === 2 ? b.headroom - a.headroom : 0) || a.index - b.index);
  return { order: order.map((entry) => entry.account), waiting };
}

/** The account a new run starts on: the first in order with room, not among `skip`. */
export function pickClaudeAccount(env: NodeJS.ProcessEnv = process.env, now: number = Date.now(), skip: ReadonlySet<string> = new Set(), model: string | null = null): ClaudeAccount | null {
  return claudeRunOrder(model, env, now).order.find((account) => !skip.has(keyOf(account))) ?? null;
}

/** The account the spawn in this async context runs as (inside onClaudeAccounts), else the one a new run would pick. */
export function currentClaudeAccount(env: NodeJS.ProcessEnv = process.env): ClaudeAccount {
  return scope.getStore() ?? pickClaudeAccount(env) ?? claudeAccounts(env)[0];
}

/** What a Claude child needs in its environment to run as the current account. */
export function claudeAccountEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const account = currentClaudeAccount(env);
  if (account.keyFile) {
    let key = "";
    try {
      key = readFileSync(account.keyFile, "utf8").trim();
    } catch {
      // Reported below without the path's contents.
    }
    if (!key) {
      throw new Error(`Writer's Claude API key file (${account.keyFile}, in WRITER_CLAUDE_ACCOUNTS) could not be read or is empty.`);
    }
    return { ANTHROPIC_API_KEY: key };
  }
  return account.dir ? { CLAUDE_CONFIG_DIR: account.dir } : {};
}

/**
 * Where an account's Claude keeps its sessions. The default login (and an
 * API key, which runs on the default folder) may run on ~/.claude or on
 * Writer's own Claude home, depending on the run's tool access (cli-home.ts),
 * so both count as its.
 */
function sessionRoots(account: ClaudeAccount, env: NodeJS.ProcessEnv, home: string): string[] {
  if (account.dir) {
    return [account.dir];
  }
  const writerHome = resolveWriterCliHome("claude", env, home)?.dir;
  return [defaultDir(env, home), ...(writerHome && existsSync(writerHome) ? [resolve(writerHome)] : [])];
}

/** Every copy of a session's transcript under these roots: `projects/<project>/<id>.jsonl`. */
function transcriptCopies(sessionId: string, roots: string[]): Array<{ root: string; file: string; size: number }> {
  const copies: Array<{ root: string; file: string; size: number }> = [];
  for (const root of new Set(roots)) {
    const projects = join(root, "projects");
    let names: string[] = [];
    try {
      names = readdirSync(projects);
    } catch {
      continue;
    }
    for (const name of names) {
      const file = join(projects, name, `${sessionId}.jsonl`);
      try {
        copies.push({ root, file, size: statSync(file).size });
      } catch {
        // Not in this project.
      }
    }
  }
  return copies;
}

/**
 * Before a session resumes on `account`: its transcript as last written (the
 * largest copy — a conversation only grows) is copied into that account's
 * folder when the copy there is missing or older, with the folder of its
 * subagents' transcripts. False when no copy is found anywhere Writer knows.
 */
export function carryClaudeSession(sessionId: string, account: ClaudeAccount, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): boolean {
  if (!/^[\w-]+$/.test(sessionId)) {
    return false;
  }
  const allRoots = [...new Set(claudeAccounts(env, home).flatMap((candidate) => sessionRoots(candidate, env, home)))];
  const copies = transcriptCopies(sessionId, allRoots);
  if (!copies.length) {
    return false;
  }
  const newest = copies.reduce((best, copy) => (copy.size > best.size ? copy : best));
  const roots = sessionRoots(account, env, home);
  if (copies.some((copy) => roots.includes(copy.root) && copy.size >= newest.size)) {
    // The account already has the conversation as last written.
    return true;
  }
  const project = relative(newest.root, dirname(newest.file));
  for (const root of roots) {
    const target = join(root, project, basename(newest.file));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(newest.file, target);
    const subagents = newest.file.slice(0, -".jsonl".length);
    if (existsSync(subagents) && statSync(subagents).isDirectory()) {
      cpSync(subagents, target.slice(0, -".jsonl".length), { recursive: true, force: true });
    }
  }
  return true;
}

/**
 * Run `attempt` on the first account with room, and when Claude says that
 * account is out of usage (or not signed in), again on the next one with
 * room. A session goes along (carryClaudeSession), or starts fresh if its
 * transcript cannot be found or copied — the conversation recap Writer sends
 * with every request carries the context then. `failure` gives the words of
 * an outcome that failed (null when it did not); a thrown error counts the
 * same way. When an account that is not signed in leaves no account with
 * room, the first listed is asked anyway: its answer says it is at its
 * limit, and when it resets.
 */
export async function onClaudeAccounts<T>(
  sessionId: string | null,
  attempt: (sessionId: string | null) => Promise<T>,
  failure: (outcome: T) => string | null,
  options: { model?: string | null; env?: NodeJS.ProcessEnv; home?: string } = {}
): Promise<{ outcome: T; account: ClaudeAccount; movedFrom: ClaudeAccount[]; signedOut: ClaudeAccount[]; waiting: ClaudeWaiting[] }> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const model = options.model ?? null;
  const tried = new Set<string>();
  const movedFrom: ClaudeAccount[] = [];
  const signedOut: ClaudeAccount[] = [];
  const first = claudeRunOrder(model, env, Date.now(), home);
  // With every account at its limit, the first is asked anyway: its answer says so, and when it resets.
  let account: ClaudeAccount = first.order[0] ?? claudeAccounts(env, home)[0];
  const carry = (target: ClaudeAccount, session: string | null): string | null => {
    if (!session) return null;
    try {
      carryClaudeSession(session, target, env, home);
      return session;
    } catch {
      return null;
    }
  };
  let session = carry(account, sessionId);
  // The last account that said it is at its limit: the answer when the accounts run out on one with no login.
  let lastLimit: { outcome: T | undefined; thrown: unknown; account: ClaudeAccount } | null = null;
  const stopOf = (text: string | null): "limit" | "signed-out" | null =>
    text === null ? null : isClaudeLimitText(text) ? "limit" : isClaudeSignedOutText(text) ? "signed-out" : null;
  for (;;) {
    tried.add(keyOf(account));
    const current: ClaudeAccount = account;
    let outcome: T | undefined;
    let stop: "limit" | "signed-out" | null;
    let thrown: unknown = null;
    try {
      outcome = await scope.run(current, () => attempt(session));
      stop = stopOf(failure(outcome));
    } catch (error) {
      stop = stopOf(error instanceof Error ? error.message : String(error));
      if (!stop) throw error;
      thrown = error;
    }
    if (stop === "limit") {
      noteClaudeLimit(current);
      lastLimit = { outcome, thrown, account: current };
    } else if (stop === "signed-out") {
      noteClaudeSignedOut(current);
      signedOut.push(current);
    }
    const untried = (candidate: ClaudeAccount) => !tried.has(keyOf(candidate));
    const next = stop === null ? undefined : claudeRunOrder(model, env, Date.now(), home).order.find(untried)
      // No login here and no account with room left: the first listed is asked anyway, for its own answer.
      ?? (stop === "signed-out" ? claudeAccounts(env, home).find((candidate) => untried(candidate) && (signedOutUntil.get(keyOf(candidate)) ?? 0) <= Date.now()) : undefined);
    if (!next) {
      const answer = stop === "signed-out" && lastLimit ? lastLimit : { outcome, thrown, account: current };
      if (answer.thrown) throw answer.thrown;
      return { outcome: answer.outcome as T, account: answer.account, movedFrom: movedFrom.filter((entry) => entry !== answer.account), signedOut, waiting: first.waiting };
    }
    movedFrom.push(current);
    account = next;
    session = carry(next, session);
  }
}

/** For tests. */
export function resetClaudeAccounts(): void {
  limitedUntil.clear();
  signedOutUntil.clear();
}
