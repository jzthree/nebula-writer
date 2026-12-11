import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { AiToolAccess } from "../src/shared";
import { blockedFor, hopAccounts } from "./hop-accounts";

/**
 * More than one Antigravity login for Writer's Antigravity runs. When the
 * account a run is on answers with its quota notice ("⚠ Individual quota
 * reached … Resets in 68h48m10s"), the run goes on with the next account
 * that has room, in the same conversation: an account folder hop set up
 * shares the default folder's conversation store, so the session reloads
 * there.
 *
 * The accounts: WRITER_ANTIGRAVITY_ACCOUNTS when set (comma separated:
 * `default` for ~/.gemini, else account folders), else the Antigravity
 * accounts hop tracks (hop-accounts.ts) less those left out of its rotation,
 * else the default login alone, as before. WRITER_ANTIGRAVITY_ACCOUNTS=default
 * turns switching off.
 *
 * An account folder runs agy the way hop does (hop2/lib/agy-accounts.js):
 * with `--gemini_dir <folder>`, in a sandbox that keeps agy from the
 * keychain, where only the default login lives, so it signs in with the
 * login kept in the folder; the sandbox also keeps a signed-out agy from
 * opening a sign-in page in the browser.
 *
 * Order: the default login while it has room (as before), then accounts
 * marked in hop to be used up first, then the most room by hop's latest
 * reading, then accounts with no reading. An account at its limit, by hop's
 * reading or by its own notice to Writer, is skipped until it resets.
 *
 * Accounts can be on different plans: one may not offer the model a run
 * asks for (an account that has only Gemini 4 Hydrogen, asked for Gemini 4
 * Carbon). agy says so when the session opens; the run then goes on with the
 * next account, as for a quota, and that account is skipped for that model
 * for a while.
 *
 * Only runs with full tool access switch: a narrower run keeps its data in
 * Writer's own folder under ~/.gemini (--app-data-dir), which holds no
 * other account's login.
 */

export interface AntigravityAccount {
  /** The account's folder (--gemini_dir), or null for the default login (~/.gemini, keychain). */
  dir: string | null;
  /** Short name for the pane: "default", or the folder's name after ".gemini_". */
  label: string;
}

const DEFAULT_ACCOUNT: AntigravityAccount = { dir: null, label: "default" };

/** How long an account that stopped a run is skipped when its notice gives no reset time. */
export const ANTIGRAVITY_LIMIT_COOLDOWN_MS = 30 * 60_000;

const SANDBOX_PROFILE = '(version 1)(allow default)(deny process-exec (literal "/usr/bin/security"))(deny process-exec (literal "/usr/bin/open"))';

/** How long an account that did not offer a model is skipped for that model (its plan may change). */
export const ANTIGRAVITY_MODEL_RECHECK_MS = 60 * 60_000;

/**
 * agy would not run the model on this account: the models the account
 * offers (agy's names for them, when it listed them) leave it out, or agy
 * turned the model down (`detail`, its words).
 */
export class AntigravityModelUnavailableError extends Error {
  constructor(readonly model: string, account: AntigravityAccount | null | undefined, offered: string[], detail: string | null = null) {
    super(`The Antigravity account ${account?.label ?? DEFAULT_ACCOUNT.label} does not offer ${model}${offered.length ? `; it offers ${offered.join(", ")}` : ""}${detail ? ` (${detail})` : ""}.`);
    this.name = "AntigravityModelUnavailableError";
  }
}

const limitedUntil = new Map<string, number>();
/** Account and model → until when the account is taken not to offer the model. */
const lacksModelUntil = new Map<string, number>();

function keyOf(account: AntigravityAccount): string {
  return account.dir ?? "default";
}

function modelKey(account: AntigravityAccount, model: string): string {
  return `${keyOf(account)}\n${model}`;
}

/** Writer saw this account turn down `model`: skip it for that model for a while. */
export function noteAntigravityModelUnavailable(account: AntigravityAccount, model: string, now: number = Date.now()): void {
  lacksModelUntil.set(modelKey(account, model), now + ANTIGRAVITY_MODEL_RECHECK_MS);
}

function lacksModel(account: AntigravityAccount, model: string | null, now: number): boolean {
  return model !== null && (lacksModelUntil.get(modelKey(account, model)) ?? 0) > now;
}

function labelFor(dir: string): string {
  return basename(dir).replace(/^\.gemini[_-]?/, "").replace(/^\./, "") || dir;
}

function expandHome(path: string, home: string): string {
  return resolve(path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path);
}

/** The folder of the default login, which runs as plain agy. */
function defaultDir(home: string): string {
  return join(home, ".gemini");
}

export function antigravityAccounts(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): AntigravityAccount[] {
  const accounts: AntigravityAccount[] = [];
  const add = (account: AntigravityAccount) => {
    if (!accounts.some((existing) => keyOf(existing) === keyOf(account))) accounts.push(account);
  };
  const asAccount = (dir: string): AntigravityAccount => (dir === defaultDir(home) ? DEFAULT_ACCOUNT : { dir, label: labelFor(dir) });
  const configured = env.WRITER_ANTIGRAVITY_ACCOUNTS?.trim();
  if (configured) {
    for (const entry of configured.split(",").map((part) => part.trim()).filter(Boolean)) {
      add(/^default$/i.test(entry) ? DEFAULT_ACCOUNT : asAccount(expandHome(entry, home)));
    }
    return accounts.length ? accounts : [DEFAULT_ACCOUNT];
  }
  add(DEFAULT_ACCOUNT);
  for (const account of hopAccounts("antigravity", env, home)) {
    if (account.excluded || account.dir === defaultDir(home)) continue;
    // Only a folder set up as an account (hop's marker) has a login of its own.
    if (existsSync(join(account.dir, ".hop-agy-account"))) add(asAccount(account.dir));
  }
  return accounts;
}

/** agy's own notice that the account is out of quota, as the whole of a short reply or an error. */
export function antigravityLimitText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length < 600 && /Individual quota reached|RESOURCE_EXHAUSTED|^\W*quota (?:reached|exceeded|exhausted)/i.test(trimmed);
}

/** agy's notice that the account is signed out. */
export function antigravitySignedOutText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length < 600 && /Authentication required|You are not logged into Antigravity|not signed in/i.test(trimmed);
}

/** "Resets in 68h48m10s" → milliseconds, or null. */
export function resetDelayMs(text: string): number | null {
  const match = /Resets in\s*(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i.exec(text);
  if (!match || !match.slice(1).some(Boolean)) {
    return null;
  }
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

/** Writer saw this account stop a run: skip it until the notice's reset time (else a while). */
export function noteAntigravityLimit(account: AntigravityAccount, text: string, now: number = Date.now()): number {
  const until = now + (resetDelayMs(text) ?? ANTIGRAVITY_LIMIT_COOLDOWN_MS);
  limitedUntil.set(keyOf(account), until);
  return until;
}

function hopReadings(env: NodeJS.ProcessEnv, home: string) {
  return new Map(hopAccounts("antigravity", env, home).map((account) => [account.dir, account]));
}

/** When this account can run `model` again, or null when it can now. */
function limitedTill(account: AntigravityAccount, model: string | null, readings: ReturnType<typeof hopReadings>, home: string, now: number): number | null {
  const noted = limitedUntil.get(keyOf(account)) ?? 0;
  if (noted > now) {
    return noted;
  }
  const reading = readings.get(account.dir ?? defaultDir(home));
  const state = blockedFor(reading?.usage ?? null, model, now);
  return state.blocked ? state.until ?? now + ANTIGRAVITY_LIMIT_COOLDOWN_MS : null;
}

/**
 * The accounts a run may use, in the order to try them, with those at their
 * limit left out (`waiting` says when each empties again) and those that
 * did not offer the model (`lacking`).
 */
export function antigravityRunOrder(model: string | null, toolAccess: AiToolAccess, env: NodeJS.ProcessEnv = process.env, now: number = Date.now(), home: string = homedir()): { order: AntigravityAccount[]; waiting: Array<{ account: AntigravityAccount; until: number }>; lacking: AntigravityAccount[] } {
  const accounts = toolAccess === "full" ? antigravityAccounts(env, home) : [DEFAULT_ACCOUNT];
  const readings = hopReadings(env, home);
  const waiting: Array<{ account: AntigravityAccount; until: number }> = [];
  const lacking: AntigravityAccount[] = [];
  const free: Array<{ account: AntigravityAccount; index: number; rank: number; headroom: number }> = [];
  accounts.forEach((account, index) => {
    if (lacksModel(account, model, now)) {
      lacking.push(account);
      return;
    }
    const until = limitedTill(account, model, readings, home, now);
    if (until !== null) {
      waiting.push({ account, until });
      return;
    }
    const reading = readings.get(account.dir ?? defaultDir(home));
    const state = blockedFor(reading?.usage ?? null, model, now);
    // The first account listed (the default login) while it has room; then
    // those to use up first; then the most room; then no reading.
    const rank = index === 0 ? 0 : reading?.spendFirst ? 1 : state.unknown ? 3 : 2;
    free.push({ account, index, rank, headroom: state.headroom ?? 0 });
  });
  free.sort((a, b) => a.rank - b.rank || b.headroom - a.headroom || a.index - b.index);
  return { order: free.map((entry) => entry.account), waiting, lacking };
}

/** How to start agy as `account`: the command and the arguments that go before agy's own. */
export function antigravityLaunch(account: AntigravityAccount | null | undefined, command: string): { file: string; args: string[] } {
  if (!account?.dir) {
    return { file: command, args: [] };
  }
  return { file: "/usr/bin/sandbox-exec", args: ["-p", SANDBOX_PROFILE, command, "--gemini_dir", account.dir] };
}

function when(at: number): string {
  return new Date(at).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/**
 * Run `attempt` on the first account with room, and when that account turns
 * out to be at its quota (or signed out, or not to offer the model), again on
 * the next, in the conversation the first opened (accounts share agy's
 * conversations). `canSwitch` says whether a retry is still safe (nothing
 * staged yet, not stopped); `onNote` hears which account a run goes on and why.
 */
export async function onAntigravityAccounts<T extends { text: string; sessionId?: string | null }>(
  options: { model: string | null; toolAccess: AiToolAccess; canSwitch: () => boolean; onNote: (note: string) => void; env?: NodeJS.ProcessEnv; home?: string },
  attempt: (account: AntigravityAccount, sessionId: string | null) => Promise<T>,
  sessionId: string | null = null
): Promise<{ result: T; account: AntigravityAccount }> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const tried = new Set<string>();
  const why: string[] = [];
  const plan = () => antigravityRunOrder(options.model, options.toolAccess, env, Date.now(), home);
  const first = plan();
  for (const { account, until } of first.waiting) {
    why.push(`${account.label} is at its quota until ${when(until)}`);
  }
  for (const account of first.lacking) {
    why.push(`${account.label} does not offer ${options.model}`);
  }
  if (!first.order.length && why.length) {
    options.onNote(first.lacking.length
      ? `No Antigravity account can run ${options.model} now: ${why.join("; ")}.`
      : `Every Antigravity account is at its quota: ${why.join("; ")}.`);
  }
  // With every account at its limit, the first is asked anyway: its notice is the answer.
  let account: AntigravityAccount = first.order[0] ?? antigravityAccounts(env, home)[0] ?? DEFAULT_ACCOUNT;
  for (;;) {
    tried.add(keyOf(account));
    if (account.dir) {
      options.onNote(`Running on the Antigravity account ${account.label}${why.length ? ` (${why.join("; ")})` : ""}.`);
    }
    let result: T;
    let stopText: string | null = null;
    let unavailable: AntigravityModelUnavailableError | null = null;
    try {
      result = await attempt(account, sessionId);
      // The next account carries on the conversation this one opened.
      sessionId = result.sessionId ?? sessionId;
      if (antigravityLimitText(result.text) || antigravitySignedOutText(result.text)) stopText = result.text;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof AntigravityModelUnavailableError) unavailable = error;
      else if (!antigravityLimitText(message) && !antigravitySignedOutText(message)) throw error;
      stopText = message;
      result = undefined as unknown as T;
      if (!options.canSwitch()) throw error;
    }
    if (stopText === null || !options.canSwitch()) {
      return { result, account };
    }
    let reason: string;
    if (unavailable) {
      noteAntigravityModelUnavailable(account, unavailable.model);
      reason = `${account.label} does not offer ${unavailable.model}`;
    } else {
      const signedOut = antigravitySignedOutText(stopText) && !antigravityLimitText(stopText);
      const until = noteAntigravityLimit(account, signedOut ? "" : stopText);
      reason = signedOut ? `${account.label} is signed out` : `${account.label} is at its quota until ${when(until)}`;
    }
    const next = plan().order.find((candidate) => !tried.has(keyOf(candidate)));
    if (!next) {
      if (result === undefined) throw new Error(unavailable && why.length ? `${stopText} No other Antigravity account can run it now: ${why.join("; ")}.` : stopText);
      return { result, account };
    }
    why.push(reason);
    account = next;
  }
}

/** For tests. */
export function resetAntigravityAccounts(): void {
  limitedUntil.clear();
  lacksModelUntil.clear();
}
