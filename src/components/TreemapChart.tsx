import { useMemo, useState } from "react";
import type { TreemapNode } from "../types/diskgate";
import { formatBytes } from "../lib/format";

interface TreemapChartProps {
  nodes: TreemapNode[];
  onDrillDown: (path: string) => void;
}

interface LayoutRect {
  node: TreemapNode;
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
}

const TILE_COLORS = [
  "#27272a",
  "#3f3f46",
  "#334155",
  "#374151",
  "#2e3440",
  "#3b4252",
  "#475569",
  "#52525b",
];

function computeSliceLayout(
  nodes: TreemapNode[],
  width: number,
  height: number
): LayoutRect[] {
  const valid = nodes.filter((n) => n.size > 0);
  const total = valid.reduce((acc, n) => acc + n.size, 0);
  if (total <= 0 || valid.length === 0) return [];

  const rects: LayoutRect[] = [];

  const partition = (
    items: TreemapNode[],
    rx: number,
    ry: number,
    rw: number,
    rh: number,
    sum: number,
    colorOffset: number
  ) => {
    if (items.length === 0 || rw <= 0 || rh <= 0 || sum <= 0) return;
    if (items.length === 1) {
      rects.push({
        node: items[0],
        x: rx,
        y: ry,
        w: rw,
        h: rh,
        color: TILE_COLORS[colorOffset % TILE_COLORS.length],
      });
      return;
    }

    let halfSum = 0;
    let splitIdx = 1;
    const target = sum / 2;
    for (let i = 0; i < items.length - 1; i++) {
      halfSum += items[i].size;
      splitIdx = i + 1;
      if (halfSum >= target) break;
    }

    const first = items.slice(0, splitIdx);
    const second = items.slice(splitIdx);
    const ratio = halfSum / sum;

    if (rw >= rh) {
      const w1 = rw * ratio;
      partition(first, rx, ry, w1, rh, halfSum, colorOffset);
      partition(second, rx + w1, ry, rw - w1, rh, sum - halfSum, colorOffset + splitIdx);
    } else {
      const h1 = rh * ratio;
      partition(first, rx, ry, rw, h1, halfSum, colorOffset);
      partition(second, rx, ry + h1, rw, rh - h1, sum - halfSum, colorOffset + splitIdx);
    }
  };

  partition(valid, 0, 0, width, height, total, 0);
  return rects;
}

export function TreemapChart({ nodes, onDrillDown }: TreemapChartProps) {
  const [hovered, setHovered] = useState<TreemapNode | null>(null);
  const width = 920;
  const height = 320;

  const rects = useMemo(
    () => computeSliceLayout(nodes, width, height),
    [nodes]
  );

  if (rects.length === 0) {
    return (
      <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/20 p-8 text-center text-xs text-zinc-500">
        No sized items in this folder.
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-xs text-zinc-400">
        <span>Click folder blocks to drill down.</span>
        <span className="font-mono text-zinc-300 tabular-nums">
          {hovered
            ? `${hovered.name} · ${formatBytes(hovered.size)} (${hovered.percent.toFixed(1)}%)`
            : `${rects.length} blocks`}
        </span>
      </div>

      <div className="overflow-hidden rounded-lg border border-zinc-800 bg-[#0b0b0d]">
        <svg viewBox={`0 0 ${width} ${height}`} className="h-auto w-full select-none">
          {rects.map((r) => {
            const pad = 2;
            const rw = Math.max(0, r.w - pad);
            const rh = Math.max(0, r.h - pad);
            const showLabel = rw > 72 && rh > 28;
            const showSize = rw > 72 && rh > 44;

            return (
              <g
                key={`${r.node.path}-${r.node.name}`}
                onMouseEnter={() => setHovered(r.node)}
                onMouseLeave={() => setHovered(null)}
                onClick={() => {
                  if (r.node.is_dir) {
                    onDrillDown(r.node.path);
                  }
                }}
                className={r.node.is_dir ? "cursor-pointer" : "cursor-default"}
              >
                <rect
                  x={r.x + pad / 2}
                  y={r.y + pad / 2}
                  width={rw}
                  height={rh}
                  rx={3}
                  fill={r.color}
                  fillOpacity={hovered?.path === r.node.path ? 0.95 : 0.78}
                  stroke="#0b0b0d"
                  strokeWidth={1}
                />
                {showLabel && (
                  <text
                    x={r.x + 8}
                    y={r.y + 18}
                    fill="#f4f4f5"
                    fontSize={11}
                    fontWeight={500}
                  >
                    {r.node.name.length > Math.floor(rw / 7)
                      ? `${r.node.name.slice(0, Math.max(3, Math.floor(rw / 7) - 1))}…`
                      : r.node.name}
                  </text>
                )}
                {showSize && (
                  <text
                    x={r.x + 8}
                    y={r.y + 34}
                    fill="#a1a1aa"
                    fontSize={10}
                  >
                    {formatBytes(r.node.size)} ({r.node.percent.toFixed(1)}%)
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
