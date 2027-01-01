import assert from "node:assert/strict";
import {
  buildUserPrompt,
  extractTerms,
  findRelevantNotes,
  numberSupport,
} from "../src/retrieval.mjs";

function appWith(files) {
  return {
    vault: {
      getMarkdownFiles: () => files.map((file) => ({ path: file.path })),
      cachedRead: async (file) => files.find((entry) => entry.path === file.path).text,
    },
    metadataCache: { getFileCache: () => null },
  };
}

const testNumber = "12 345 678 901";
const fixtures = [
  {
    path: "10_Alltagsdokumente/40_Steuern/Thema Steuer 2025.md",
    text: `# Thema Steuer 2025\n\nIdentifikationsnummer ${testNumber}\nFinanzamt: Musterstadt`,
  },
  {
    path: "10_Projekte/Beherbergungssteuer Hürth 2027.md",
    text: "Steuer-ID: Beherbergungssteuer. Steuerlicher Satz fünf Prozent. Steuer für die Gemeinde.",
  },
  {
    path: "DOK-057 ELSTER.md",
    text: "Freischaltung Benutzerkonto\nIdentifikationsnummer " + testNumber + "\nFrist 15.11.2025",
  },
  { path: "Recipe.md", text: "Steuer für den Ofen, aber kein Satz." },
];

const terms = extractTerms("Was ist meine Steuer-ID?");
assert.equal(terms.find((t) => t.term === "identifikationsnummer").weight, 4);
assert.ok(!terms.some((t) => t.term === "meine"));

const result = await findRelevantNotes(appWith(fixtures), "Was ist meine Steuer-ID?");
assert.equal(result.notes[0].path, "10_Alltagsdokumente/40_Steuern/Thema Steuer 2025.md");
assert.ok(result.notes.some((note) => note.path === "DOK-057 ELSTER.md"));
assert.ok(result.notes[0].text.includes(testNumber));
const prompt = buildUserPrompt("Was ist meine Steuer-ID?", result);
assert.ok(prompt.includes("Auszug 1"));
assert.ok(prompt.includes("Thema Steuer 2025.md"));
assert.deepEqual(numberSupport(`Ihre Steuer-ID ist ${testNumber}.`, result), { total: 1, supported: 1 });
assert.deepEqual(numberSupport("Eine erfundene Nummer: 99 999 999 999.", result), { total: 1, supported: 0 });

const none = await findRelevantNotes(appWith(fixtures), "Was ist das Wetter?");
assert.equal(none.notes.length, 0);
console.log("retrieval tests: OK");
