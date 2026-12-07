import type { Note, ReplacementAnnotation, ReplacementScope } from "@/lib/db/schema";
import { previewReplacement } from "@/lib/notes/replace";

export type TermCheckParagraph = {
  scope: ReplacementScope;
  sectionId?: string;
  exampleIndex?: number;
  text: string;
};

export type LocalTermSuggestion = {
  en: string;
  zh: string;
  reason: string;
};

export function getTermCheckParagraphs(
  note: Note,
  term: { en: string; zh: string },
  scopes: ReplacementScope[],
  annotations: ReplacementAnnotation[] = [],
): TermCheckParagraph[] {
  const preview = previewReplacement(note, term, scopes, annotations);
  const paragraphs = new Map<string, TermCheckParagraph>();
  for (const hit of preview.hits) {
    const key = `${hit.scope}:${hit.sectionId ?? ""}:${hit.exampleIndex ?? ""}`;
    if (paragraphs.has(key)) continue;
    const section = note.sections.find((item) => item.id === hit.sectionId);
    const text = hit.scope === "summary"
      ? note.summary
      : hit.scope === "heading"
        ? section?.heading
        : hit.scope === "body"
          ? section?.body
          : section?.examples[hit.exampleIndex ?? 0]?.text;
    if (text !== undefined) {
      paragraphs.set(key, {
        scope: hit.scope,
        sectionId: hit.sectionId,
        exampleIndex: hit.exampleIndex,
        text,
      });
    }
  }
  return [...paragraphs.values()];
}

export function localTermSuggestions(
  note: Note,
  term: { en: string; zh: string },
  scopes: ReplacementScope[],
  annotations: ReplacementAnnotation[] = [],
): LocalTermSuggestion[] {
  return previewReplacement(note, term, scopes, annotations).hits.map((hit) => ({
    en: hit.before,
    zh: term.zh,
    reason: term.zh.trim() && !term.zh.includes("待补充")
      ? "命中本地词库，请核对释义是否一致"
      : "命中术语，建议补充中文释义",
  }));
}
