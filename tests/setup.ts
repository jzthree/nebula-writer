import "@testing-library/jest-dom/vitest";

const localStorageData = new Map<string, string>();

if (typeof window !== "undefined") {
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      clear: () => localStorageData.clear(),
      getItem: (key: string) => localStorageData.get(key) ?? null,
      removeItem: (key: string) => {
        localStorageData.delete(key);
      },
      setItem: (key: string, value: string) => {
        localStorageData.set(key, String(value));
      }
    }
  });
}

// Tests spawn fake CLIs constantly; keep their transcripts out of the
// developer's real ~/.nebula-writer/cli-transcripts. Individual tests that
// exercise transcript writing point this at a temp dir themselves.
process.env.WRITER_CLI_TRANSCRIPTS ??= "off";

// Fake Codex CLIs in the suite speak `codex exec`; the app-server transport has its own tests.
process.env.WRITER_CODEX_TRANSPORT ??= "exec";

// Conversations persist to SQLite; tests use an in-memory store.
process.env.WRITER_CONVERSATIONS_DB ??= ":memory:";

// Staging vets each changed sentence with a model CLI; the suite's fake CLIs
// do not answer vetting prompts. Vetting tests inject their own vetter.
process.env.WRITER_SENTENCE_VETTING ??= "off";

// Prompts must not depend on whether this machine has the style skill
// installed; the writing-style tests point at their own fixture.
process.env.WRITER_STYLE_SKILL_DIR ??= "off";

// Fake agents run as the default login only: the developer's hop accounts (~/.hop2) stay out of the suite.
process.env.WRITER_HOP_HOME ??= "off";
