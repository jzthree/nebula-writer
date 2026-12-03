/**
 * hop commands a full-access run may use without asking. The author wants
 * Writer's agent to be able to ask another hop session's agent (for a number,
 * a result, a check) and read its answer; a background run has nobody to
 * approve that, so Antigravity's question was declined and Claude's auto mode
 * may refuse it. These are pre-approved, and nothing else is:
 *  - hop send / hopa message: message another session's agent, typed when it
 *    is free (Writer's run is no hop session, so the answer stays in that
 *    session for the run to read);
 *  - hop who / hop whoami / hopa trajectory / hopa term read / hopa term wait:
 *    see who there is, and read or wait for the answer.
 * Commands that type raw input, run shell commands in a terminal, spawn,
 * close or schedule are not among them.
 */

const PREAPPROVED_HOP_COMMANDS: readonly string[][] = [
  ["hop", "send"],
  ["hop", "who"],
  ["hop", "whoami"],
  ["hopa", "message"],
  ["hopa", "trajectory"],
  ["hopa", "term", "read"],
  ["hopa", "term", "wait"]
];

/** Claude Code allow rules for the same commands (its own matcher handles compound commands). */
export const CLAUDE_HOP_ALLOWED_TOOLS: readonly string[] = PREAPPROVED_HOP_COMMANDS.map((words) => `Bash(${words.join(" ")}:*)`);

const PLAIN = /[A-Za-z0-9_\-.,:=@%+/]/;

/**
 * The words of a command line that is one simple command, or null when it is
 * anything more: a pipe or list, a redirect, a substitution or variable
 * (also inside double quotes), a glob, a comment, an escape outside quotes,
 * or an unclosed quote. Strict on purpose: what it cannot read plainly is
 * left for the agent's own approval.
 */
export function simpleCommandWords(line: string): string[] | null {
  const text = line.trim();
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return null;
      word += text.slice(i + 1, end);
      inWord = true;
      i = end + 1;
    } else if (c === '"') {
      i += 1;
      let closed = false;
      while (i < text.length) {
        const d = text[i];
        if (d === '"') {
          closed = true;
          i += 1;
          break;
        }
        if (d === "$" || d === "`") return null;
        if (d === "\\") {
          const next = text[i + 1];
          if (next === undefined) return null;
          if ('"\\$`'.includes(next)) {
            word += next;
            i += 2;
            continue;
          }
        }
        word += d;
        i += 1;
      }
      if (!closed) return null;
      inWord = true;
    } else if (c === " " || c === "\t") {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
      i += 1;
    } else if (PLAIN.test(c)) {
      word += c;
      inWord = true;
      i += 1;
    } else {
      return null;
    }
  }
  if (inWord) words.push(word);
  return words;
}

/** Whether a command line is one of the pre-approved hop commands, run on its own. */
export function isPreapprovedHopCommand(line: unknown): boolean {
  if (typeof line !== "string") return false;
  const words = simpleCommandWords(line);
  return !!words && PREAPPROVED_HOP_COMMANDS.some((command) => command.length <= words.length && command.every((word, index) => words[index] === word));
}
