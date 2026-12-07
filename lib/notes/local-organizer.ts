import { generatedNoteSchema, type GeneratedNote } from "@/lib/api/contracts";
import type { TranscriptSegment } from "@/lib/db/schema";

type Sentence = {
  text: string;
  start: number;
  end: number;
  segmentIndex: number;
};

const FILLER_PATTERN = /然后呢|就是说|嗯|啊|呃|这个|那个|对吧/g;
const TOPIC_SIGNAL_PATTERN = /^(?:接下来|下面|首先|其次|然后|另外|此外|最后|总结|所以|因此|但是|不过|其实|第一|第二|第三|举个例子|比如说)/;
const HEADING_GUIDE_PATTERN = /^(?:接下来(?:我们来看(?:看)?)?|下面|首先|其次|然后|另外|此外|最后|总结|所以|因此|但是|不过|其实|第一|第二|第三|举个例子|比如说|我们来看(?:看)?|我们来看看)/;
const EXAMPLE_PATTERN = /比如|例如|举个例子|像是|举例|比方说/;
const ENGLISH_TERM_PATTERN = /[A-Za-z][A-Za-z0-9+#.\-]{1,}/g;
const STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "of",
  "and",
  "or",
  "to",
  "in",
  "is",
  "are",
  "you",
  "we",
  "it",
  "this",
  "that",
  "for",
  "on",
  "with",
  "as",
  "at",
  "by",
  "from",
  "be",
  "not",
  "do",
  "does",
  "was",
  "were",
  "i",
  "he",
  "she",
  "they",
  "them",
  "our",
  "your",
  "its",
  "if",
  "then",
  "than",
  "so",
  "but",
]);

function cleanText(text: string): string {
  return text
    .replace(FILLER_PATTERN, "")
    .replace(/\s+/g, " ")
    .replace(/([\u3400-\u9fff])([A-Za-z0-9+#.\-]+)/g, "$1 $2")
    .replace(/([A-Za-z0-9+#.\-]+)([\u3400-\u9fff])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
}

function splitLongSentence(text: string): string[] {
  const hanCount = (text.match(/[㐀-鿿]/g) ?? []).length;
  if (hanCount <= 60) return [text];
  const boundary = text.slice(60).search(/[，；]/);
  if (boundary < 0) return [text];
  const index = 60 + boundary;
  const first = text.slice(0, index + 1).replace(/[，；]$/, "。");
  const second = text.slice(index + 1).replace(/^[，。！？；…、\s]+/, "").trim();
  return second ? [first, second] : [first];
}

function splitSentences(segments: TranscriptSegment[]): Sentence[] {
  return segments.flatMap((segment, segmentIndex) => {
    const text = cleanText(segment.text);
    return (text.match(/[^。！？；…]+[。！？；…]*/g) ?? [])
      .map((sentence) => sentence.trim())
      .filter((sentence) => sentence && !/^[，。！？；…、\s]+$/.test(sentence))
      .flatMap((sentence) => splitLongSentence(sentence))
      .map((sentence) => ({
        text: sentence,
        start: segment.start,
        end: segment.end,
        segmentIndex,
      }));
  });
}

function chapterDuration(sentences: Sentence[]): number {
  return sentences[sentences.length - 1].end - sentences[0].start;
}

function splitInitialChapters(sentences: Sentence[]): Sentence[][] {
  const chapters: Sentence[][] = [];
  for (const [index, sentence] of sentences.entries()) {
    const previous = sentences[index - 1];
    const startsChapter = index === 0
      || TOPIC_SIGNAL_PATTERN.test(sentence.text)
      || sentence.start - previous.end >= 8;
    if (startsChapter || chapters.length === 0) chapters.push([]);
    chapters[chapters.length - 1].push(sentence);
  }
  return chapters;
}

function mergeShortChapters(chapters: Sentence[][]): Sentence[][] {
  const merged: Sentence[][] = [];
  for (const chapter of chapters) {
    const isShort = chapterDuration(chapter) < 20 || chapter.length < 2;
    if (isShort && merged.length > 0) merged[merged.length - 1].push(...chapter);
    else merged.push([...chapter]);
  }
  return merged;
}

function partitionByCount(sentences: Sentence[], count: number): Sentence[][] {
  const target = Math.min(count, sentences.length);
  return Array.from({ length: target }, (_, index) => {
    const start = Math.floor(index * sentences.length / target);
    const end = Math.floor((index + 1) * sentences.length / target);
    return sentences.slice(start, end);
  });
}

function partitionByTime(sentences: Sentence[], count: number): Sentence[][] {
  if (sentences.length <= 1) return [sentences];
  const start = sentences[0].start;
  const duration = Math.max(sentences[sentences.length - 1].end - start, 0);
  if (duration === 0) return partitionByCount(sentences, count);
  const groups: Sentence[][] = Array.from({ length: count }, () => []);
  for (const sentence of sentences) {
    const index = Math.max(0, Math.min(count - 1, Math.floor((sentence.start - start) / duration * count)));
    groups[index].push(sentence);
  }
  return groups.filter((group) => group.length > 0);
}

function formatTime(seconds: number): string {
  const wholeSeconds = Math.max(0, Math.floor(seconds));
  return `${Math.floor(wholeSeconds / 60).toString().padStart(2, "0")}:${(wholeSeconds % 60).toString().padStart(2, "0")}`;
}

function makeHeading(sentences: Sentence[], index: number, title: string): string {
  const withoutSignal = sentences[0].text.replace(HEADING_GUIDE_PATTERN, "");
  const tokens = withoutSignal.match(/[A-Za-z0-9+#][A-Za-z0-9+#.\-]*|[㐀-鿿]/g) ?? [];
  let heading = "";
  let width = 0;
  tokenLoop: for (const token of tokens) {
    for (const character of token) {
      const characterWidth = character.charCodeAt(0) <= 127 ? 0.55 : 1;
      if (width + characterWidth > 18) break tokenLoop;
      heading += character;
      width += characterWidth;
    }
    if (width >= 18) break;
  }
  heading = heading.trim().replace(/[。！？；…，、：,.!?;:]+$/, "");
  return heading || title.trim() || `第 ${index + 1} 部分（${formatTime(sentences[0].start)}）`;
}

function makeBody(sentences: Sentence[]): string {
  const body = sentences.map((sentence) => sentence.text).reduce((result, sentence) => {
    if (!result) return sentence;
    return `${result}${/[。！？；…]$/.test(result) ? "" : "，"}${sentence}`;
  }, "");
  const terminated = /[。！？；…]$/.test(body) ? body : `${body}。`;
  return terminated.length > 600 ? `${terminated.slice(0, 599)}…` : terminated;
}

function characterSet(text: string): Set<string> {
  return new Set((text.replace(/[^\p{L}\p{N}]/gu, "")).split(""));
}

function makeSummary(sections: GeneratedNote["sections"], firstChapter: Sentence[]): string {
  const headings = sections.slice(0, 3).map((section) => section.heading).join("；");
  const secondSentence = firstChapter[1]?.text.trim();
  const secondChapterBody = sections[1]?.body ? sections[1].body.slice(0, 40) : "";
  let supplement = secondSentence || secondChapterBody;
  if (!supplement) {
    const firstSentence = firstChapter[0].text;
    const headingCharacters = characterSet(sections[0].heading);
    const sentenceCharacters = characterSet(firstSentence);
    const overlap = [...headingCharacters].filter((character) => sentenceCharacters.has(character)).length;
    const similarity = headingCharacters.size === 0 ? 0 : overlap / headingCharacters.size;
    const firstBody = sections[0].body;
    const headingPrefix = similarity > 0.6 && firstBody.startsWith(firstSentence)
      ? firstSentence
      : sections[0].heading;
    const remainingBody = firstBody.startsWith(headingPrefix)
      ? firstBody.slice(headingPrefix.length)
      : firstBody;
    supplement = remainingBody.replace(/^[，。！？；…\s]+/, "").slice(0, 40);
  }
  if (!supplement) {
    const paragraphCount = sections[0].body.split(/[。！？；…]/).filter((part) => part.trim()).length;
    supplement = `本章共 ${paragraphCount} 段`;
  }
  return `${headings}：${supplement}`.slice(0, 120);
}

function makeExamples(sentences: Sentence[]): GeneratedNote["sections"][number]["examples"] {
  const examples = sentences.filter((sentence) => EXAMPLE_PATTERN.test(sentence.text));
  const selected = examples.length > 0
    ? examples.slice(0, 3)
    : sentences.length >= 3 ? [sentences[sentences.length - 1]] : [];
  return selected.map((sentence) => ({
    text: sentence.text,
    refs: [{ t: sentence.start, segmentIndex: sentence.segmentIndex }],
  }));
}

export const TERM_LIMIT = 20;

function extractTerms(sentences: Sentence[]): GeneratedNote["terms"] {
  const terms = new Map<string, { en: string; count: number; firstSeen: number }>();
  let firstSeen = 0;
  const text = sentences.map((sentence) => sentence.text).join(" ");
  function addCandidate(en: string): void {
    const normalized = en.toLowerCase();
    if (STOP_WORDS.has(normalized)) return;
    const existing = terms.get(normalized);
    if (existing) existing.count += 1;
    else {
      terms.set(normalized, { en, count: 1, firstSeen });
      firstSeen += 1;
    }
  }
  for (const match of text.matchAll(ENGLISH_TERM_PATTERN)) addCandidate(match[0]);
  for (const match of text.matchAll(/《([^》]+)》/g)) addCandidate(match[1]);
  for (const match of text.matchAll(/[“「『"]([^”」』"]+)[”」』"]/g)) addCandidate(match[1]);
  return [...terms.values()]
    .filter((term) => term.count >= 2)
    .sort((left, right) => right.count - left.count || left.firstSeen - right.firstSeen)
    .slice(0, TERM_LIMIT)
    .map((term) => ({
      en: term.en,
      zh: "（待补充）",
    }));
}

export function mergePolishedTerms(
  localTerms: GeneratedNote["terms"],
  modelTerms: GeneratedNote["terms"],
): GeneratedNote["terms"] {
  const modelByName = new Map<string, GeneratedNote["terms"][number]>();
  for (const term of modelTerms) {
    const normalized = term.en.toLowerCase();
    if (!modelByName.has(normalized)) modelByName.set(normalized, term);
  }
  const seen = new Set<string>();
  const matched: GeneratedNote["terms"] = [];
  const modelOnly: GeneratedNote["terms"] = [];
  const localOnly: GeneratedNote["terms"] = [];
  for (const term of localTerms) {
    const normalized = term.en.toLowerCase();
    const modelTerm = modelByName.get(normalized);
    if (seen.has(normalized) || !modelTerm) continue;
    seen.add(normalized);
    matched.push({ ...term, zh: modelTerm.zh });
  }
  for (const term of modelTerms) {
    const normalized = term.en.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    modelOnly.push(term);
  }
  for (const term of localTerms) {
    const normalized = term.en.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    localOnly.push(term);
  }
  return [...matched, ...modelOnly, ...localOnly].slice(0, TERM_LIMIT);
}

export function organizeNotesLocally(input: {
  title: string;
  segments: TranscriptSegment[];
}): GeneratedNote {
  const sentences = splitSentences(input.segments);
  if (sentences.length === 0) throw new Error("转写稿清理后没有有效句子，无法本地整理");

  let chapters = mergeShortChapters(splitInitialChapters(sentences));
  const duration = sentences[sentences.length - 1].end - sentences[0].start;
  if (duration > 8 * 60) {
    const target = Math.min(8, Math.max(4, Math.round(duration / 180)));
    if (chapters.length > 8) chapters = partitionByTime(sentences, 8);
    else if (chapters.length < target) chapters = partitionByTime(sentences, target);
  } else {
    if (chapters.length > 8) chapters = partitionByTime(sentences, 8);
    else if (chapters.length < 3) chapters = partitionByTime(sentences, 3);
  }

  const sections = chapters.map((sentencesInChapter, index) => ({
    heading: makeHeading(sentencesInChapter, index, input.title),
    body: makeBody(sentencesInChapter),
    level: 0 as const,
    uncertain: false as const,
    examples: makeExamples(sentencesInChapter),
  }));
  return generatedNoteSchema.parse({
    summary: makeSummary(sections, chapters[0]),
    sections,
    terms: extractTerms(sentences),
  });
}
