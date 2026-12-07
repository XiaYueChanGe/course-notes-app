import type { Mindmap, MindmapNode, Note } from "@/lib/db/schema";

export function isMindmapValid(note: Note, mindmap?: Mindmap): boolean {
  return Boolean(mindmap && mindmap.status !== "none" && note.status !== "stale" && (mindmap.source === "manual" || mindmap.contentHash === note.contentHash));
}

export function deriveMindmapTree(title: string, note: Note): MindmapNode {
  return {
    id: "root",
    label: title,
    children: note.sections.map((section) => {
      const timestamps = section.examples.flatMap((example) => example.refs.map((ref) => ref.t));
      const sectionTime = timestamps.length > 0 ? Math.min(...timestamps) : undefined;
      return {
        id: `section-${section.id}`,
        label: section.heading,
        ...(sectionTime !== undefined ? { t: sectionTime } : {}),
        children: [
          ...(section.body
            ? [{ id: `point-${section.id}`, label: section.body, children: [] }]
            : []),
          ...section.examples.map((example, index) => ({
            id: `example-${section.id}-${index}`,
            label: example.text,
            ...(example.refs[0] ? { t: example.refs[0].t } : {}),
            children: [],
          })),
        ],
      };
    }),
  };
}

export function createDraftMindmap(courseId: string, title: string, note: Note): Mindmap {
  return {
    courseId,
    tree: deriveMindmapTree(title, note),
    builtFromNoteVersion: note.version,
    syncedAt: null,
    status: "base",
    source: "local",
    contentHash: note.contentHash,
  };
}

export function getMindmapExportSource(note: Note, mindmap?: Mindmap): "ai" | "local" | "manual" | null {
  if (!isMindmapValid(note, mindmap) || !mindmap) return null;
  if (mindmap.source === "manual") return "manual";
  return mindmap.source === "local" || mindmap.status === "base" ? "local" : "ai";
}

export type PositionedMindmapNode = {
  node: MindmapNode;
  depth: number;
  x: number;
  y: number;
  width: number;
  height: number;
  lines: string[];
  parent?: PositionedMindmapNode;
};

export function wrapMindmapLabel(label: string, maxUnits = 10): string[] {
  const lines: string[] = [];
  for (const paragraph of label.split("\n")) {
    let line = "";
    let units = 0;
    for (const glyph of Array.from(paragraph)) {
      const weight = glyph.charCodeAt(0) <= 0x7f ? 0.55 : 1;
      if (line && units + weight > maxUnits) {
        lines.push(line);
        line = glyph;
        units = weight;
      } else {
        line += glyph;
        units += weight;
      }
    }
    lines.push(line);
  }
  return lines;
}

export function layoutMindmap(
  tree: MindmapNode,
  measure: (line: string) => number,
  fontSize: number,
  options?: { collapsedIds?: Set<string>; collapsible?: boolean },
): { nodes: PositionedMindmapNode[]; width: number; height: number } {
  const nodes: PositionedMindmapNode[] = [];
  const collapsedIds = options?.collapsedIds ?? new Set<string>();
  const collapsible = options?.collapsible ?? true;
  const lineHeight = fontSize * 1.5;
  let cursor = 24;
  let maxRight = 0;

  function visit(node: MindmapNode, depth: number, parent?: PositionedMindmapNode) {
    const lines = wrapMindmapLabel(node.label);
    const width = Math.min(320, Math.ceil(Math.max(...lines.map(measure)) + 24));
    const height = lines.length * lineHeight + 24;
    const positioned: PositionedMindmapNode = {
      node,
      depth,
      x: 24 + depth * 344,
      y: cursor,
      width,
      height,
      lines,
      parent,
    };
    cursor += height + 16;
    maxRight = Math.max(maxRight, positioned.x + width);
    nodes.push(positioned);
    if (!collapsible || !collapsedIds.has(node.id)) {
      for (const child of node.children) visit(child, depth + 1, positioned);
    }
  }

  visit(tree, 0);
  return { nodes, width: Math.max(120, maxRight + 24), height: Math.max(120, cursor + 8) };
}

export function updateMindmapNodeLabel(tree: MindmapNode, id: string, label: string): MindmapNode {
  return {
    ...tree,
    label: tree.id === id ? label : tree.label,
    children: tree.children.map((child) => updateMindmapNodeLabel(child, id, label)),
  };
}
