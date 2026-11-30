import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * What hop (the terminal host that moves its own agent sessions between
 * accounts when one runs out) knows about this machine's agent accounts,
 * read from its files: every account it tracks with its latest usage
 * reading (~/.hop2/usage-readings.json, rewritten every minute or two while
 * hop runs) and the person's settings for its rotation (~/.hop2/accounts.json:
 * folders left out, folders to use up first). Writer only reads them, and
 * does its own switching (antigravity-accounts.ts). Without hop (no such
 * folder, or WRITER_HOP_HOME=off) there is nothing here, and a file in a
 * shape Writer does not know reads as nothing.
 */

export type HopAgent = "claude" | "codex" | "antigravity";

export interface UsageMeter {
  label?: string;
  /** Points of the window used, 0–100. */
  percent: number;
  /** When the window empties again (ms), or null when unknown. */
  resetsAt: number | null;
  /** The one model the meter limits ("Fable"), or the several it does. */
  model?: string | null;
  models?: string[] | null;
}

export interface AgentUsage {
  available?: boolean;
  reached?: boolean;
  ordinaryAllowed?: boolean;
  email?: string | null;
  meters?: UsageMeter[];
}

export interface HopAccount {
  dir: string;
  usage: AgentUsage | null;
  /** When hop read the usage (ms), or null. */
  usageAt: number | null;
  /** Left out of hop's rotation by the person. */
  excluded: boolean;
  /** Marked to be used up first (a plan about to end). */
  spendFirst: boolean;
}

export function hopHome(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string | null {
  const configured = env.WRITER_HOP_HOME?.trim();
  if (configured && /^(off|0|none|false)$/i.test(configured)) {
    return null;
  }
  const dir = configured ? resolve(configured === "~" ? home : configured.startsWith("~/") ? join(home, configured.slice(2)) : configured) : join(home, ".hop2");
  return existsSync(dir) ? dir : null;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** The `agent` accounts hop tracks, each with its latest reading and the person's rotation settings. */
export function hopAccounts(agent: HopAgent, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): HopAccount[] {
  const dir = hopHome(env, home);
  if (!dir) {
    return [];
  }
  const readings = readJson(join(dir, "usage-readings.json"));
  if (!readings || typeof readings !== "object" || Array.isArray(readings)) {
    return [];
  }
  const settings = readJson(join(dir, "accounts.json")) as { excluded?: unknown; spendFirst?: unknown } | null;
  const excluded = new Set(strings(settings?.excluded));
  const spendFirst = new Set(strings(settings?.spendFirst));
  const accounts: HopAccount[] = [];
  for (const [key, value] of Object.entries(readings as Record<string, unknown>)) {
    if (!key.startsWith(`${agent}:`)) {
      continue;
    }
    const accountDir = key.slice(agent.length + 1);
    const reading = (value && typeof value === "object" ? value : {}) as { at?: unknown; usage?: unknown };
    const usage = reading.usage && typeof reading.usage === "object" ? reading.usage as AgentUsage : null;
    accounts.push({
      dir: accountDir,
      usage: usage && Array.isArray(usage.meters) ? usage : null,
      usageAt: typeof reading.at === "number" ? reading.at : null,
      excluded: excluded.has(accountDir),
      spendFirst: spendFirst.has(accountDir)
    });
  }
  return accounts;
}

const norm = (text: unknown) => String(text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");

/** The meters that limit `model`: the account-wide ones and those that name it (every meter when the model is not known). */
export function metersFor(usage: AgentUsage | null, model: string | null): UsageMeter[] {
  const all = Array.isArray(usage?.meters) ? usage.meters : [];
  const wanted = norm(model);
  return all.filter((meter) => {
    if (!meter.model && !meter.models) return true;
    if (!wanted) return true;
    const names = meter.model ? [meter.model] : meter.models ?? [];
    return names.some((name) => wanted.includes(norm(name)) || norm(name).includes(wanted));
  });
}

/**
 * Whether `model` is at a limit on an account with this reading (hop's own
 * rule, hop2/lib/agent-usage.js blockedFor): `until` is when the limiting
 * window empties, `headroom` the points left on the fullest meter. A window
 * whose reset has passed counts as empty. `unknown` when there is no reading.
 */
export function blockedFor(usage: AgentUsage | null, model: string | null, now: number = Date.now()): { blocked: boolean; unknown: boolean; until: number | null; headroom: number | null } {
  if (!usage || usage.available === false) {
    return { blocked: false, unknown: true, until: null, headroom: null };
  }
  let worst: { used: number; meter: UsageMeter } | null = null;
  for (const meter of metersFor(usage, model)) {
    const live = meter.resetsAt === null || !Number.isFinite(meter.resetsAt) || meter.resetsAt > now;
    const used = live ? Number(meter.percent) || 0 : 0;
    if (!worst || used > worst.used) {
      worst = { used, meter };
    }
  }
  const used = worst?.used ?? 0;
  if (used >= 100) {
    return { blocked: true, unknown: false, until: worst?.meter.resetsAt || null, headroom: 0 };
  }
  if (usage.reached || usage.ordinaryAllowed === false) {
    return { blocked: true, unknown: false, until: null, headroom: 0 };
  }
  return { blocked: false, unknown: false, until: null, headroom: Math.max(0, 100 - used) };
}
