// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationStore, onConversationChange, resetConversationStore } from "../server/conversation-store";
import { conversationTag } from "../src/conversationSync";
import { createWriterApp } from "../server/app";

let store: ConversationStore;

beforeEach(() => {
  store = new ConversationStore(":memory:");
});

afterEach(() => {
  store.close();
});

const turn = (id: string, text = id) => ({ id, turn: { id, role: "user", text } });

describe("conversation store", () => {
  it("restores the latest page, earlier pages on demand, and the sessions to resume", () => {
    for (let index = 1; index <= 5; index += 1) {
      store.write("word:/a.docx", { turns: [turn(`t${index}`)] });
    }
    store.write("word:/a.docx", { sessions: { codex: "thread-1" } });
    const latest = store.read("word:/a.docx", { limit: 2 });
    expect(latest.turns.map((entry) => entry.id)).toEqual(["t4", "t5"]);
    expect(latest.sessions).toEqual({ codex: "thread-1" });
    const earlier = store.read("word:/a.docx", { limit: 2, before: latest.before });
    expect(earlier.turns.map((entry) => entry.id)).toEqual(["t2", "t3"]);
    const first = store.read("word:/a.docx", { limit: 2, before: earlier.before });
    expect(first.turns.map((entry) => entry.id)).toEqual(["t1"]);
    expect(first.before).toBeNull();
    expect(store.read("word:/other.docx").turns).toEqual([]);
  });

  it("updates a turn in place, keeping its position", () => {
    store.write("k", { turns: [turn("a"), turn("b")] });
    store.write("k", { turns: [{ id: "a", turn: { id: "a", role: "assistant", text: "done" } }] });
    expect(store.read("k").turns.map((entry) => [entry.id, (entry.turn as { text: string }).text])).toEqual([["a", "done"], ["b", "b"]]);
  });

  it("returns each page's suggestions and card states, and every pending suggestion with the first page", () => {
    store.write("k", {
      turns: [turn("old"), turn("new")],
      suggestions: [{ id: "s-old", turnId: "old", suggestion: { title: "old" } }, { id: "s-new", turnId: "new", suggestion: { title: "new" } }, { id: "s-done", turnId: "old", suggestion: { title: "done" } }],
      cards: { "s-old": { state: { outcome: "pending" }, pending: true }, "s-done": { state: { outcome: "applied" }, pending: false } }
    });
    const latest = store.read("k", { limit: 1 });
    expect(latest.turns.map((entry) => entry.id)).toEqual(["new"]);
    // s-old is pending from an earlier page; s-done (decided, earlier page) waits for its page.
    expect(latest.suggestions.map((entry) => entry.id).sort()).toEqual(["s-new", "s-old"]);
    expect(latest.cards).toEqual({ "s-old": { outcome: "pending" } });
    const earlier = store.read("k", { limit: 1, before: latest.before });
    expect(earlier.suggestions.map((entry) => entry.id).sort()).toEqual(["s-done", "s-old"]);
    expect(earlier.cards["s-done"]).toEqual({ outcome: "applied" });
  });

  it("starts a new conversation without the earlier turns or sessions, and clears entirely", () => {
    store.write("k", { turns: [turn("a")], sessions: { claude: "s1" }, suggestions: [{ id: "p", turnId: "a", suggestion: {} }], cards: { p: { state: {}, pending: true } } });
    store.reset("k", "new");
    const fresh = store.read("k");
    expect(fresh.turns).toEqual([]);
    expect(fresh.sessions).toEqual({});
    expect(fresh.suggestions.map((entry) => entry.id)).toEqual(["p"]);
    store.write("k", { turns: [turn("b")] });
    expect(store.read("k").turns.map((entry) => entry.id)).toEqual(["b"]);
    store.reset("k", "clear");
    expect(store.read("k")).toMatchObject({ turns: [], suggestions: [], sessions: {} });
  });

  it("reads what changed since a revision, for another pane on the same document", () => {
    const heard: Array<[string, number]> = [];
    const stop = onConversationChange((key, rev) => heard.push([key, rev]));
    try {
      const first = store.write("k", { turns: [turn("a"), turn("b")], suggestions: [{ id: "s1", turnId: "b", suggestion: { title: "one" } }], cards: { s1: { state: { outcome: null }, pending: true } } });
      expect(store.read("k").rev).toBe(first);
      const second = store.write("k", { turns: [{ id: "a", turn: { id: "a", role: "user", text: "edited" } }, turn("c")], cards: { s1: { state: { outcome: "applied" }, pending: false } }, sessions: { claude: "sess-1" } });
      expect(second).toBe(first + 1);
      const changes = store.changes("k", first);
      // Changed turns come in conversation order (a before c), with the decision and the session.
      expect(changes.turns.map((entry) => [entry.id, (entry.turn as { text: string }).text])).toEqual([["a", "edited"], ["c", "c"]]);
      expect(changes.suggestions).toEqual([]);
      expect(changes.cards).toEqual({ s1: { outcome: "applied" } });
      expect(changes).toMatchObject({ rev: second, epoch: 0, sessions: { claude: "sess-1" } });
      expect(store.changes("k", second).turns).toEqual([]);
      expect(store.changes("k", 0).suggestions.map((entry) => entry.id)).toEqual(["s1"]);
      // Starting over is a new epoch and revision: the next changes are the new conversation's.
      const reset = store.reset("k", "new");
      expect(reset).toEqual({ epoch: 1, rev: second + 1 });
      const after = store.write("k", { turns: [turn("d")] });
      expect(store.changes("k", second)).toMatchObject({ epoch: 1, rev: after, sessions: {} });
      expect(store.changes("k", second).turns.map((entry) => entry.id)).toEqual(["d"]);
      // Clearing forgets everything but keeps counting, so a pane that knew the old revision sees it.
      expect(store.reset("k", "clear")).toEqual({ epoch: 2, rev: after + 1 });
      expect(store.changes("k", after)).toMatchObject({ epoch: 2, turns: [], suggestions: [], cards: {} });
      expect(heard).toEqual([["k", first], ["k", second], ["k", second + 1], ["k", after], ["k", after + 1]]);
    } finally {
      stop();
    }
  });

  it("adds revisions to a store saved before them", () => {
    const dir = mkdtempSync(join(tmpdir(), "writer-conversations-"));
    const path = join(dir, "conversations.sqlite");
    try {
      const old = new DatabaseSync(path);
      old.exec(`
        CREATE TABLE conversations (key TEXT PRIMARY KEY, epoch INTEGER NOT NULL DEFAULT 0, sessions TEXT NOT NULL DEFAULT '{}', next_seq INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);
        CREATE TABLE turns (key TEXT NOT NULL, id TEXT NOT NULL, epoch INTEGER NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (key, id));
        CREATE TABLE suggestions (key TEXT NOT NULL, id TEXT NOT NULL, turn_id TEXT, json TEXT NOT NULL, PRIMARY KEY (key, id));
        CREATE TABLE cards (key TEXT NOT NULL, suggestion_id TEXT NOT NULL, pending INTEGER NOT NULL, updated INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (key, suggestion_id));
        INSERT INTO conversations VALUES ('k', 0, '{"codex":"t-1"}', 2, '2026-12-01T00:00:00Z');
        INSERT INTO turns VALUES ('k', 'old', 0, 1, '{"id":"old","role":"user","text":"before revisions"}');
      `);
      old.close();
      const upgraded = new ConversationStore(path);
      expect(upgraded.read("k")).toMatchObject({ rev: 0, sessions: { codex: "t-1" }, turns: [{ id: "old" }] });
      const rev = upgraded.write("k", { turns: [turn("new")] });
      expect(rev).toBe(1);
      expect(upgraded.changes("k", 0).turns.map((entry) => entry.id)).toEqual(["new"]);
      upgraded.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tags a key for the change notice without giving the key away", () => {
    const key = "word:file:///Users/me/Grants/R01 Draft.docx";
    expect(conversationTag(key)).toBe(conversationTag(key));
    expect(conversationTag(key)).not.toBe(conversationTag(`${key} `));
    expect(conversationTag(key)).toMatch(/^[0-9a-z]{6,12}$/);
  });

  it("stays fast however long the conversation grows", () => {
    const big = "x".repeat(2_000);
    for (let batch = 0; batch < 100; batch += 1) {
      const turns = Array.from({ length: 100 }, (_, index) => turn(`t${batch * 100 + index}`, big));
      const suggestions = turns.map((entry) => ({ id: `s-${entry.id}`, turnId: entry.id, suggestion: { title: entry.id } }));
      store.write("long", { turns, suggestions, cards: Object.fromEntries(suggestions.map((entry) => [entry.id, { state: { outcome: "applied" }, pending: false }])) });
    }
    const started = performance.now();
    const latest = store.read("long", { limit: 40 });
    const earlier = store.read("long", { limit: 40, before: latest.before });
    store.write("long", { turns: [turn("one-more")] });
    const elapsed = performance.now() - started;
    expect(latest.turns).toHaveLength(40);
    expect(earlier.turns[39].id).toBe("t9959");
    // 10,000 turns (20 MB): a page read and an append stay in milliseconds.
    expect(elapsed).toBeLessThan(100);
  });
});

describe("conversation API", () => {
  afterEach(() => resetConversationStore());

  it("writes, pages and resets a document's conversation", async () => {
    const server = createWriterApp().listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (path: string, body: unknown) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const get = (query: Record<string, string>) => fetch(`${base}/api/conversations?${new URLSearchParams(query)}`);
    try {
      const key = "word:file:///Users/me/Grant Draft.docx";
      const written = await post("/api/conversations/write", { key, turns: [turn("a"), turn("b")], sessions: { codex: "t-1" } });
      expect(written.status).toBe(200);
      const { rev } = await written.json() as { rev: number };
      const more = await (await post("/api/conversations/write", { key, turns: [turn("c")] })).json() as { rev: number };
      expect(more.rev).toBe(rev + 1);
      const changes = await (await fetch(`${base}/api/conversations/changes?${new URLSearchParams({ key, since: String(rev) })}`)).json();
      expect(changes.turns.map((entry: { id: string }) => entry.id)).toEqual(["c"]);
      expect(changes).toMatchObject({ rev: rev + 1, sessions: { codex: "t-1" } });
      expect((await fetch(`${base}/api/conversations/changes?since=1`)).status).toBe(400);
      const page = await (await get({ key, limit: "1" })).json();
      expect(page.turns.map((entry: { id: string }) => entry.id)).toEqual(["c"]);
      expect(page.sessions).toEqual({ codex: "t-1" });
      const earlier = await (await get({ key, limit: "1", before: String(page.before) })).json();
      expect(earlier.turns.map((entry: { id: string }) => entry.id)).toEqual(["b"]);
      const reset = await post("/api/conversations/reset", { key, mode: "new" });
      expect(await reset.json()).toEqual({ ok: true, epoch: 1, rev: rev + 2 });
      expect((await (await get({ key })).json()).turns).toEqual([]);
      expect((await get({ key: "" })).status).toBe(400);
      expect((await post("/api/conversations/write", { key, turns: [{ turn: {} }] })).status).toBe(400);
    } finally {
      server.close();
    }
  });
});
