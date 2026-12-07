import type { TranscriptSegment } from "@/lib/db/schema";

function combineSegments(segments: TranscriptSegment[], index: number): TranscriptSegment {
  const first = segments[0];
  const last = segments[segments.length - 1];
  return {
    i: index,
    start: first.start,
    end: last.end,
    text: segments.map((segment) => segment.text).join(""),
    lowConfidence: segments.some((segment) => segment.lowConfidence),
  };
}

export function mergeTranscriptSegments(
  segments: TranscriptSegment[],
  minimumDuration: number,
): TranscriptSegment[] {
  const merged: TranscriptSegment[] = [];
  let group: TranscriptSegment[] = [];

  for (const segment of segments) {
    group.push(segment);
    if (segment.end - group[0].start >= minimumDuration) {
      merged.push(combineSegments(group, merged.length));
      group = [];
    }
  }

  if (group.length > 0) merged.push(combineSegments(group, merged.length));
  return merged;
}
