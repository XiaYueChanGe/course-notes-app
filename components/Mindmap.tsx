"use client";

import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { MindmapNode } from "@/lib/db/schema";
import { layoutMindmap, wrapMindmapLabel } from "@/lib/mindmap";

type EditingNode = { id: string; value: string };

export default function Mindmap({
  tree,
  svgRef,
  collapsible = true,
  intrinsicSize = false,
  onEditNode,
  onEditingChange,
  onEmptyLabel,
}: {
  tree: MindmapNode;
  svgRef?: RefObject<SVGSVGElement | null>;
  collapsible?: boolean;
  intrinsicSize?: boolean;
  onEditNode?: (id: string, label: string) => Promise<void>;
  onEditingChange?: (editing: boolean) => void;
  onEmptyLabel?: () => void;
}) {
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set());
  const [font, setFont] = useState<{ size: number; canvasFont: string } | null>(null);
  const [editing, setEditing] = useState<EditingNode | null>(null);
  const internalRef = useRef<SVGSVGElement | null>(null);
  const editingRef = useRef<EditingNode | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  function assignSvg(element: SVGSVGElement | null) {
    internalRef.current = element;
    if (svgRef) svgRef.current = element;
  }

  useEffect(() => {
    const element = internalRef.current;
    if (!element) return;
    const computed = getComputedStyle(element);
    setFont({
      size: parseFloat(computed.fontSize),
      canvasFont: `${computed.fontStyle} ${computed.fontWeight} ${computed.fontSize} ${computed.fontFamily}`,
    });
  }, []);

  useEffect(() => () => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
  }, []);

  const layout = useMemo(() => {
    if (!font) return null;
    const context = document.createElement("canvas").getContext("2d");
    if (!context) return null;
    context.font = font.canvasFont;
    return layoutMindmap(tree, (line) => context.measureText(line).width, font.size, { collapsedIds, collapsible });
  }, [tree, collapsedIds, collapsible, font]);

  function toggle(id: string) {
    setCollapsedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function startEditing(node: MindmapNode) {
    if (!onEditNode) return;
    const next = { id: node.id, value: node.label };
    editingRef.current = next;
    setEditing(next);
    onEditingChange?.(true);
  }

  async function commitEditing() {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    const current = editingRef.current;
    if (!current || !onEditNode) return;
    if (!current.value.trim()) {
      onEmptyLabel?.();
      cancelEditing();
      return;
    }
    try {
      await onEditNode(current.id, current.value);
      if (editingRef.current?.id === current.id) {
        editingRef.current = null;
        setEditing(null);
        onEditingChange?.(false);
      }
    } catch {
    }
  }

  function scheduleSave() {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void commitEditing(), 800);
  }

  function cancelEditing() {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    editingRef.current = null;
    setEditing(null);
    onEditingChange?.(false);
  }

  if (!layout || !font) {
    return <svg ref={assignSvg} className="mindmap-svg" aria-label="正在测量课程思维导图" />;
  }

  return (
    <svg
      ref={assignSvg}
      className={`mindmap-svg${intrinsicSize ? " mindmap-page-svg" : ""}`}
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      width={intrinsicSize ? layout.width : undefined}
      height={intrinsicSize ? layout.height : undefined}
      xmlns="http://www.w3.org/2000/svg"
      role={onEditNode ? "group" : "img"}
      aria-label="课程思维导图"
    >
      {layout.nodes.map((item) =>
        item.parent ? (
          <path
            key={`line-${item.node.id}`}
            d={`M ${item.parent.x + item.parent.width} ${item.parent.y + item.parent.height / 2} C ${item.parent.x + item.parent.width + 17} ${item.parent.y + item.parent.height / 2}, ${item.x - 17} ${item.y + item.height / 2}, ${item.x} ${item.y + item.height / 2}`}
            fill="none"
            stroke="var(--gold-500)"
            strokeWidth="1.5"
          />
        ) : null,
      )}
      {layout.nodes.map((item) => {
        const canCollapse = collapsible && item.node.children.length > 0;
        const collapsed = collapsedIds.has(item.node.id);
        const isEditing = editing?.id === item.node.id;
        const editHeight = isEditing
          ? Math.max(item.height, wrapMindmapLabel(editing?.value ?? "").length * font.size * 1.5 + 24)
          : item.height;
        return (
          <g
            key={item.node.id}
            data-node-id={item.node.id}
            data-line-height={font.size * 1.5}
            transform={`translate(${item.x} ${item.y})`}
            className={canCollapse ? "mindmap-node expandable" : "mindmap-node"}
            role={onEditNode || canCollapse ? "button" : undefined}
            tabIndex={onEditNode || canCollapse ? 0 : undefined}
            aria-label={onEditNode ? `编辑节点 ${item.node.label}` : canCollapse ? `${collapsed ? "展开" : "折叠"} ${item.node.label}` : undefined}
            onClick={canCollapse && !onEditNode ? () => toggle(item.node.id) : undefined}
            onDoubleClick={onEditNode ? () => startEditing(item.node) : undefined}
            onKeyDown={onEditNode
              ? (event) => {
                  if (event.target !== event.currentTarget) return;
                  if (event.key === "Enter" || event.key === " ") event.preventDefault();
                  if (event.key === "Enter") startEditing(item.node);
                }
              : canCollapse
                ? (event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      toggle(item.node.id);
                    }
                  }
                : undefined}
            onKeyUp={onEditNode
              ? (event) => {
                  if (event.target !== event.currentTarget) return;
                  if (event.key === " ") {
                    event.preventDefault();
                    startEditing(item.node);
                  }
                }
              : undefined}
          >
            <rect
              width={item.width}
              height={item.height}
              rx="8"
              fill={item.depth === 0 ? "var(--jade-900)" : "var(--paper-0)"}
              stroke={item.depth === 0 ? "var(--gold-500)" : "var(--paper-200)"}
            />
            {item.lines.map((line, index) => (
              <text
                className="mindmap-label-line"
                key={`${item.node.id}-${index}`}
                x="12"
                y={12 + font.size + index * font.size * 1.5}
                fontSize={font.size}
                fill={item.depth === 0 ? "var(--paper-50)" : "var(--ink-800)"}
              >
                {line}
              </text>
            ))}
            {canCollapse && (
              <text
                x="-8"
                y={12 + font.size}
                fontSize={font.size}
                textAnchor="middle"
                fill="var(--jade-700)"
              >
                {collapsed ? "+" : "−"}
              </text>
            )}
            {isEditing && (
              <foreignObject x="0" y="0" width={item.width} height={editHeight} className="mindmap-node-editor">
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void commitEditing();
                  }}
                >
                  <textarea
                    aria-label={`编辑节点 ${item.node.label}`}
                    value={editing.value}
                    autoFocus
                    style={{ width: item.width, height: editHeight, fontSize: font.size, lineHeight: `${font.size * 1.5}px` }}
                    onFocus={() => {
                      if (saveTimer.current) clearTimeout(saveTimer.current);
                    }}
                    onChange={(event) => {
                      const next = { id: item.node.id, value: event.target.value };
                      editingRef.current = next;
                      setEditing(next);
                      scheduleSave();
                    }}
                    onBlur={scheduleSave}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        cancelEditing();
                      }
                      if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault();
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        void commitEditing();
                      }
                    }}
                  />
                  <button className="mindmap-sr-only" type="submit" aria-label="保存节点文字">保存</button>
                </form>
              </foreignObject>
            )}
          </g>
        );
      })}
    </svg>
  );
}
