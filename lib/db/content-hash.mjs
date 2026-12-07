async function sha256(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function transcriptContentHash(transcript) {
  return sha256({ segments: transcript.segments.map((segment) => segment.text) });
}

export function noteContentHash(note) {
  return sha256({
    summary: note.summary,
    sections: note.sections.map((section) => ({
      heading: section.heading,
      body: section.body,
      examples: section.examples.map((example) => example.text),
    })),
    terms: note.terms.map((term) => ({ en: term.en, zh: term.zh })),
  });
}
