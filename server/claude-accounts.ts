import { AsyncLocalStorage } from "node:async_hooks";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

/**
 * Several Claude logins for Writer's Claude runs, used in order: when one
 * stops at its usage limit, the run goes on with the next one that has room.
 *
 * WRITER_CLAUDE_ACCOUNTS lists them, comma separated: `default` is the login
 * Claude Code uses with no CLAUDE_CONFIG_DIR (~/.claude), anything else is a
 * Claude config folder signed in to its own account (CLAUDE_CONFIG_DIR, as
 * `claude /login` with that folder set leaves it, e.g. `default,~/.claude_team`).
 * Unset, Writer uses the default login only, as before.
 *
 * A Claude session lives in the folder of the account that started it, so a
 * run that moves to another account starts a fresh session there; the
 * conversation recap Writer sends with every request carries the context.
 */

export interface ClaudeAccount {
  /** CLAUDE_CONFIG_DIR, or null for the default login. */
  dir: string | null;
  /** Short name for the pane and the logs: "default", or the folder's name. */
  label: string;
}

const DEFAULT_ACCOUNT: ClaudeAccount = { dir: null, label: "default" };

/** How long an account that stopped at its limit is skipped before Writer tries it again. */
export const CLAUDE_LIMIT_COOLDOWN_MS = 30 * 60_000;

const limitedUntil = new Map<string, number>();
/** Which account each Claude session belongs to (a session resumes only there). */
const sessionAccounts = new Map<string, string>();
const scope = new AsyncLocalStorage<ClaudeAccount>();

function keyOf(account: ClaudeAccount): string {
  return account.dir ?? "default";
}

export function claudeAccounts(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): ClaudeAccount[] {
  const raw = env.WRITER_CLAUDE_ACCOUNTS?.trim();
  if (!raw) {
    return [DEFAULT_ACCOUNT];
  }
  const accounts: ClaudeAccount[] = [];
  for (const entry of raw.split(",").map((part) => part.trim()).filter(Boolean)) {
    const account = /^default$/i.test(entry)
      ? DEFAULT_ACCOUNT
      : (() => {
        const dir = resolve(entry === "~" ? home : entry.startsWith("~/") ? join(home, entry.slice(2)) : entry);
        return { dir, label: basename(dir).replace(/^\./, "") || dir };
      })();
    if (!accounts.some((existing) => keyOf(existing) === keyOf(account))) {
      accounts.push(account);
    }
  }
  return accounts.length ? accounts : [DEFAULT_ACCOUNT];
}

/** Claude's own words when an account is out of usage ("You've hit your weekly limit", "You've reached your Fable limit", …). */
export function isClaudeLimitText(text: string): boolean {
  return /\b(hit|reached) your [\w\s-]{0,40}limit\b|\busage limit\b|\bout of (usage )?credits?\b/i.test(text);
}

export function noteClaudeLimit(account: ClaudeAccount, now: number = Date.now()): void {
  limitedUntil.set(keyOf(account), now + CLAUDE_LIMIT_COOLDOWN_MS);
}

function isLimited(account: ClaudeAccount, now: number): boolean {
  return (limitedUntil.get(keyOf(account)) ?? 0) > now;
}

/** The account a new run starts on: the first in order that has not just stopped at its limit. */
export function pickClaudeAccount(env: NodeJS.ProcessEnv = process.env, now: number = Date.now(), skip: ReadonlySet<string> = new Set()): ClaudeAccount | null {
  const candidates = claudeAccounts(env).filter((account) => !skip.has(keyOf(account)));
  return candidates.find((account) => !isLimited(account, now)) ?? null;
}

/** The account the spawn in this async context runs as (inside onClaudeAccounts), else the one a new run would pick. */
export function currentClaudeAccount(env: NodeJS.ProcessEnv = process.env): ClaudeAccount {
  return scope.getStore() ?? pickClaudeAccount(env) ?? claudeAccounts(env)[0];
}

/** What a Claude child needs in its environment to run as the current account. */
export function claudeAccountEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const account = currentClaudeAccount(env);
  return account.dir ? { CLAUDE_CONFIG_DIR: account.dir } : {};
}

/**
 * Run `attempt` on the session's account (or the first with room), and when
 * Claude says that account is out of usage, again on the next one with room,
 * as a fresh session. A thrown error that is a limit counts the same way.
 */
export async function onClaudeAccounts<T>(
  sessionId: string | null,
  attempt: (sessionId: string | null) => Promise<T>,
  hitLimit: (outcome: T) => boolean,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ outcome: T; account: ClaudeAccount; movedFrom: ClaudeAccount[] }> {
  const accounts = claudeAccounts(env);
  const tried = new Set<string>();
  const movedFrom: ClaudeAccount[] = [];
  const sessionAccount = sessionId ? accounts.find((account) => keyOf(account) === (sessionAccounts.get(sessionId) ?? keyOf(accounts[0]))) : undefined;
  let session = sessionAccount && !isLimited(sessionAccount, Date.now()) ? sessionId : null;
  // With every account stopped at its limit lately, the first is tried again (its limit may have reset).
  let account: ClaudeAccount = (session ? sessionAccount : null) ?? pickClaudeAccount(env) ?? accounts[0];
  for (;;) {
    tried.add(keyOf(account));
    const current: ClaudeAccount = account;
    let outcome: T;
    try {
      outcome = await scope.run(current, () => attempt(session));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      let next: ClaudeAccount | null = null;
      if (isClaudeLimitText(message)) {
        noteClaudeLimit(current);
        next = pickClaudeAccount(env, Date.now(), tried);
      }
      if (!next) {
        throw error;
      }
      movedFrom.push(current);
      account = next;
      session = null;
      continue;
    }
    if (hitLimit(outcome)) {
      noteClaudeLimit(current);
      const next: ClaudeAccount | null = pickClaudeAccount(env, Date.now(), tried);
      if (next) {
        movedFrom.push(current);
        account = next;
        session = null;
        continue;
      }
    }
    return { outcome, account: current, movedFrom };
  }
}

export function rememberClaudeSession(sessionId: string | null | undefined, account: ClaudeAccount): void {
  if (sessionId) {
    sessionAccounts.set(sessionId, keyOf(account));
  }
}

/** For tests. */
export function resetClaudeAccounts(): void {
  limitedUntil.clear();
  sessionAccounts.clear();
}
