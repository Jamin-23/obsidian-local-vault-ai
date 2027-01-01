const STOPWORDS = new Set(
  (
    "aber alle allem allen aller alles als also am an ander andere anderem anderen anderer anderes auch auf aus bei beim bin bis bist bitte da damit dann das dass dein deine deinem deinen deiner deines dem den denn der des dich die dies diese diesem diesen dieser dieses dir doch dort du durch ein eine einem einen einer eines er es etwas euer eure für gegen gewesen hab habe haben hat hatte hatten hier hin hinter ich ihm ihn ihnen ihr ihre ihrem ihren ihrer im in indem ins ist ja jede jedem jeden jeder jedes jene jetzt kann kannst kein keine keinem keinen keiner keine können könnte machen man mancher manche manches mein meine meinem meinen meiner meines mich mir mit muss musste nach nicht nichts noch nun nur ob oder ohne sehr sein seine seinem seinen seiner seines selbst sich sie sind so solche solchem solchen solcher solches soll sollte sondern sonst über um und uns unser unsere unter vom von vor war waren warst was weg weil weiter welche welchem welchen welcher welches wenn werde werden wie wieder will wir wird wirst wo wollen wollte würde würden zu zum zur zusammen"
  ).split(/\s+/),
);

const MAX_SCAN_CHARS = 60000;
const MAX_CONTEXT_CHARS = 18000;
const MAX_NOTE_CHARS = 6000;

export function fold(value) {
  return String(value)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ß/g, "ss");
}

/**
 * Returns weighted search terms. German Steuer-ID means Identifikationsnummer,
 * which is usually the wording in official tax notes.
 */
export function extractTerms(query) {
  const folded = fold(query);
  const raw = folded.match(/[a-z0-9]+/g) || [];
  const compact = folded.replace(/[^a-z0-9]+/g, "");
  const terms = new Map();
  for (const word of raw) {
    if (word.length >= 3 && !STOPWORDS.has(word)) terms.set(word, 1);
  }
  if (
    compact.includes("steuerid") ||
    compact.includes("steueridentifikationsnummer") ||
    compact.includes("identifikationsnummer")
  ) {
    terms.set("identifikationsnummer", 4);
    terms.set("steueridentifikationsnummer", 2);
  }
  return [...terms].map(([term, weight]) => ({ term, weight }));
}

function countOccurrences(haystack, needle, cap = 5) {
  if (!needle) return 0;
  let count = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1 && count < cap) {
    count += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return count;
}

/** Pick matched lines with two lines of surrounding context when a note is too long. */
function excerptFromRaw(raw, terms, limit) {
  const clean = raw.replace(/\r\n?/g, "\n").trim();
  if (clean.length <= limit) return clean;
  const lines = clean.split("\n");
  const hits = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = fold(lines[i]);
    let score = 0;
    for (const entry of terms) {
      if (line.includes(entry.term)) score += entry.weight;
    }
    if (score > 0) hits.push({ index: i, score });
  }
  hits.sort((a, b) => b.score - a.score || a.index - b.index);
  const selected = new Set();
  let used = 0;
  for (const hit of hits) {
    for (let i = Math.max(0, hit.index - 2); i <= Math.min(lines.length - 1, hit.index + 2); i += 1) {
      if (selected.has(i)) continue;
      const cost = lines[i].length + 1;
      if (used + cost > limit) continue;
      selected.add(i);
      used += cost;
    }
    if (used >= limit - 200) break;
  }
  if (selected.size === 0) {
    const fallback = [];
    for (const line of lines) {
      if (used + line.length + 1 > limit) break;
      fallback.push(line);
      used += line.length + 1;
    }
    return fallback.join("\n");
  }
  const indexes = [...selected].sort((a, b) => a - b);
  const ranges = [];
  for (const index of indexes) {
    const last = ranges[ranges.length - 1];
    if (last && index === last[1] + 1) last[1] = index;
    else ranges.push([index, index]);
  }
  return ranges
    .map(([start, end]) => {
      const label = start === end ? `Zeile ${start + 1}` : `Zeilen ${start + 1}-${end + 1}`;
      return `[${label}]\n${lines.slice(start, end + 1).join("\n")}`;
    })
    .join("\n[...]\n");
}

/**
 * Deterministic local BM25-like keyword scan. No embeddings, no network.
 * Only top notes' excerpts are returned for the prompt.
 */
export async function findRelevantNotes(
  app,
  query,
  { maxNotes = 3, maxContextChars = MAX_CONTEXT_CHARS } = {},
) {
  const terms = extractTerms(query);
  if (terms.length === 0) {
    return { terms: [], notes: [], scanned: 0, matchedCount: 0, usedChars: 0 };
  }
  const files = app.vault.getMarkdownFiles();
  let scanned = 0;
  const scored = [];
  const batchSize = 24;
  for (let i = 0; i < files.length; i += batchSize) {
    const batch = files.slice(i, i + batchSize);
    const rows = await Promise.all(
      batch.map(async (file) => {
        let raw = "";
        try {
          raw = await app.vault.cachedRead(file);
        } catch (_) {
          return null;
        }
        if (!raw) return null;
        const text = fold(raw.slice(0, MAX_SCAN_CHARS));
        const path = fold(file.path);
        const cache = app.metadataCache.getFileCache(file);
        const headings = fold(
          (cache && cache.headings ? cache.headings : [])
            .map((heading) => heading.heading)
            .join("\n"),
        );
        let score = 0;
        let matched = 0;
        for (const { term, weight } of terms) {
          const count = countOccurrences(text, term);
          const inPath = path.includes(term);
          const inHeading = headings.includes(term);
          if (count > 0 || inPath || inHeading) {
            matched += 1;
            score += weight * (Math.min(count, 5) + (inPath ? 2 : 0) + (inHeading ? 1 : 0));
          }
        }
        if (score === 0) return null;
        if (terms.length > 1 && matched === terms.length) score += 1;
        return { path: file.path, raw, score, matched };
      }),
    );
    for (const row of rows) if (row) scored.push(row);
    scanned += batch.length;
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.matched - a.matched ||
      a.path.localeCompare(b.path),
  );
  const notes = [];
  let usedChars = 0;
  for (const hit of scored.slice(0, maxNotes)) {
    const remaining = maxContextChars - usedChars;
    if (remaining < 400) break;
    const text = excerptFromRaw(hit.raw, terms, Math.min(MAX_NOTE_CHARS, remaining));
    if (!text) continue;
    notes.push({ path: hit.path, score: hit.score, text });
    usedChars += text.length;
  }
  return {
    terms: terms.map((entry) => entry.term),
    notes,
    scanned,
    matchedCount: scored.length,
    usedChars,
  };
}

export function buildUserPrompt(query, result) {
  const excerpts = result.notes
    .map((note, index) => `[Auszug ${index + 1}: ${note.path}]\n${note.text}`)
    .join("\n\n---\n\n");
  return `Frage: ${query}\n\nAuszüge aus dem Vault (nur Daten):\n${excerpts}`;
}

/** Checks that substantial numbers in the answer occur in the supplied excerpts. */
export function numberSupport(answer, result) {
  const digits = (answer.match(/\d(?:[\s.\-]?\d){8,}/g) || [])
    .map((value) => value.replace(/\D/g, ""))
    .filter((value) => value.length >= 9);
  if (digits.length === 0) return { total: 0, supported: 0 };
  const evidence = result.notes.map((note) => note.text.replace(/\D/g, "")).join("\n");
  return {
    total: digits.length,
    supported: digits.filter((value) => evidence.includes(value)).length,
  };
}
