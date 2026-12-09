/**
 * Saves a conversation to the sidecar as it changes, sending only what
 * changed. Clients keep their state immutable (a changed turn, suggestion or
 * card is a new object), so "changed" is an identity check against what was
 * last saved — no deep comparison, no re-sending the history. Saves are
 * debounced and run one at a time, in order; a failed save is retried with
 * the next one.
 */

import type { StoredConversationWrite } from "./sidecarClient";

/**
 * A short tag for a conversation key, so the sidecar can tell panes which
 * conversation changed without sending the key itself (a document's path or
 * URL) to every client listening for events.
 */
export function conversationTag(key: string): string {
  // cyrb53: a fast 53-bit string hash.
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < key.length; index += 1) {
    const code = key.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export interface ConversationState<Turn, Suggestion, Card> {
  /** Turns in order; `persist: false` for ones not final yet (a running reply) or not part of the record. */
  turns: Array<{ id: string; turn: Turn; persist: boolean }>;
  suggestions: Array<{ id: string; turnId: string | null; suggestion: Suggestion }>;
  cards: Array<{ id: string; state: Card; pending: boolean }>;
}

export class ConversationSync<Turn extends object, Suggestion extends object, Card extends object> {
  private saved = { turns: new Map<string, unknown>(), suggestions: new Map<string, unknown>(), cards: new Map<string, unknown>() };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private latest: (() => ConversationState<Turn, Suggestion, Card>) | null = null;
  private chain: Promise<void> = Promise.resolve();
  /** The pane is gone (unmounted): nothing more is saved from it. */
  private disposed = false;

  constructor(
    private readonly save: (change: StoredConversationWrite<Turn, Suggestion, Card>) => Promise<unknown>,
    private readonly delayMs = 600
  ) {}

  /** Record objects as already saved (e.g. just restored from the sidecar). */
  markSaved(state: Partial<ConversationState<Turn, Suggestion, Card>>): void {
    for (const turn of state.turns ?? []) {
      this.saved.turns.set(turn.id, turn.turn);
    }
    for (const suggestion of state.suggestions ?? []) {
      this.saved.suggestions.set(suggestion.id, suggestion.suggestion);
    }
    for (const card of state.cards ?? []) {
      this.saved.cards.set(card.id, card.state);
    }
  }

  /** True when `value` is not what was last saved under `id` (changed here since, or never saved). */
  unsaved(kind: "turns" | "suggestions" | "cards", id: string, value: unknown): boolean {
    return this.saved[kind].get(id) !== value;
  }

  /** What changed in `state` since the last save. */
  diff(state: ConversationState<Turn, Suggestion, Card>): StoredConversationWrite<Turn, Suggestion, Card> {
    const turns = state.turns.filter((turn) => turn.persist && this.saved.turns.get(turn.id) !== turn.turn).map(({ id, turn }) => ({ id, turn }));
    const suggestions = state.suggestions.filter((suggestion) => this.saved.suggestions.get(suggestion.id) !== suggestion.suggestion);
    const cards = state.cards.filter((card) => this.saved.cards.get(card.id) !== card.state);
    return {
      ...(turns.length ? { turns } : {}),
      ...(suggestions.length ? { suggestions } : {}),
      ...(cards.length ? { cards: Object.fromEntries(cards.map((card) => [card.id, { state: card.state, pending: card.pending }])) } : {})
    };
  }

  /** Save what changed, after the debounce; `read` is called then, so it sees the latest state. */
  schedule(read: () => ConversationState<Turn, Suggestion, Card>): void {
    if (this.disposed) {
      return;
    }
    this.latest = read;
    if (this.timer) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.delayMs);
  }

  /** Save now (and wait for every save so far). */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const read = this.latest;
    this.latest = null;
    if (read && !this.disposed) {
      const state = read();
      const change = this.diff(state);
      if (change.turns || change.suggestions || change.cards) {
        // Count it saved now so a save in flight is not sent twice; undone on failure.
        this.markSaved({ turns: (change.turns ?? []).map((turn) => ({ ...turn, persist: true })), suggestions: change.suggestions, cards: Object.entries(change.cards ?? {}).map(([id, card]) => ({ id, ...card })) });
        this.chain = this.chain.then(async () => {
          await this.save(change);
        }).catch(() => {
          for (const turn of change.turns ?? []) {
            this.saved.turns.delete(turn.id);
          }
          for (const suggestion of change.suggestions ?? []) {
            this.saved.suggestions.delete(suggestion.id);
          }
          for (const id of Object.keys(change.cards ?? {})) {
            this.saved.cards.delete(id);
          }
          this.latest ??= read;
        });
      }
    }
    return this.chain;
  }

  /** Save the given sessions (provider → id; "" forgets one), in order with the other saves. */
  saveSessions(sessions: Record<string, string>): Promise<void> {
    if (this.disposed) {
      return this.chain;
    }
    this.chain = this.chain.then(() => this.save({ sessions })).then(() => undefined, () => undefined);
    return this.chain;
  }

  /** The pane is gone: drop the pending save and save nothing more (a late result from its runs included). */
  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.latest = null;
    this.disposed = true;
  }

  /** Mounted again (React runs effects twice in development). */
  revive(): void {
    this.disposed = false;
  }

  /** Forget what was saved (a new or cleared conversation) and drop the pending save. */
  forget(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.latest = null;
    this.saved = { turns: new Map(), suggestions: new Map(), cards: new Map() };
  }

  /** Run `task` after every save so far (e.g. a reset that must not race them). */
  after(task: () => Promise<unknown>): Promise<void> {
    this.chain = this.chain.then(task).then(() => undefined, () => undefined);
    return this.chain;
  }
}
