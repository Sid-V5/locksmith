import React, { useMemo, useState } from 'react';
import type { CascadeGraph, CascadeNode, NodeTone } from '@locksmith/core';

interface CascadeGraphSvgProps {
  graph: CascadeGraph;
  mode: 'before' | 'after';
  /** Phase 1 is safe but still takes ACCESS EXCLUSIVE briefly for catalog-only changes */
  briefLock?: boolean;
}

const TONE_PALETTE: Record<
  NodeTone,
  { fill: string; stroke: string; badgeBg: string; badgeText: string }
> = {
  crimson: {
    fill: 'var(--svg-crimson-fill, #FFF5F4)',
    stroke: 'var(--crimson-border, #E2483D)',
    badgeBg: 'var(--crimson-bg, #FFECEB)',
    badgeText: 'var(--crimson-ink, #AE2E24)',
  },
  amber: {
    fill: 'var(--svg-amber-fill, #FFFCF0)',
    stroke: 'var(--amber-border, #E56910)',
    badgeBg: 'var(--amber-bg, #FFF7D6)',
    badgeText: 'var(--amber-ink, #974F0C)',
  },
  blue: {
    fill: 'var(--svg-blue-fill, #F2F7FF)',
    stroke: 'var(--accent-blue, #1D7AFC)',
    badgeBg: 'var(--accent-blue-bg, #E9F2FF)',
    badgeText: 'var(--accent-blue, #0C66E4)',
  },
  green: {
    fill: 'var(--svg-green-fill, #F3FCF8)',
    stroke: 'var(--green-border, #22A06B)',
    badgeBg: 'var(--green-bg, #DCFFF1)',
    badgeText: 'var(--green-ink, #216E4E)',
  },
  neutral: {
    fill: 'var(--bg-subtle, #F7F8F9)',
    stroke: 'var(--border-strong, #C1C7D0)',
    badgeBg: 'var(--bg-muted, #F1F2F4)',
    badgeText: 'var(--text-secondary, #44546F)',
  },
};

/** Tables LockSmith found no lock on, either because there is none or because it can't tell. */
const isQuiet = (node: CascadeNode) => node.role === 'SAFE' || node.role === 'UNKNOWN';

const toneOf = (node: CascadeNode, mode: 'before' | 'after') =>
  mode === 'before' ? node.beforeTone : node.afterTone;

const lockOf = (node: CascadeNode, mode: 'before' | 'after') =>
  toneOf(node, mode) === 'neutral' ? 'UNKNOWN' : mode === 'before' ? node.beforeLock : node.afterLock;

interface PositionedNode {
  node: CascadeNode;
  colIdx: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

function shortLockLabel(lock: string): string {
  if (lock === 'ACCESS EXCLUSIVE') return 'ACCESS EXCL';
  if (lock === 'SHARE ROW EXCLUSIVE') return 'SHARE ROW EXCL';
  if (lock === 'SHARE UPDATE EXCLUSIVE') return 'SHARE UPD EXCL';
  return lock;
}

export const CascadeGraphSvg: React.FC<CascadeGraphSvgProps> = ({ graph, mode, briefLock }) => {
  const [selectedTable, setSelectedTable] = useState<string | null>(null);

  const layout = useMemo(() => {
    const nodeW = 172;
    const nodeH = 74;
    const colGap = 104;
    const rowGap = 30;
    const padX = 20;
    const padY = 22;

    // Topological ER columns:
    // - Upstream SAFE parent tables referenced by directly locked tables go on the LEFT (col 0)
    // - Directly locked tables go next (epicenter), ordered by lock severity
    // - Hop-1 FK cascaded tables go next
    // - Hop-2+ FK cascaded tables (and any remaining safe tables) go on the RIGHT
    const directSet = new Set(graph.nodes.filter((n) => n.role === 'DIRECT_LOCK').map((n) => n.table));
    const upstreamSafeParents = new Set<string>();
    for (const edge of graph.edges) {
      if (directSet.has(edge.fromTable) && !directSet.has(edge.toTable)) {
        const parentNode = graph.nodes.find((n) => n.table === edge.toTable);
        if (parentNode && isQuiet(parentNode)) {
          upstreamSafeParents.add(parentNode.table);
        }
      }
    }

    const columns: CascadeNode[][] = [];
    const upstream = graph.nodes.filter((n) => upstreamSafeParents.has(n.table));
    const direct = graph.nodes.filter((n) => n.role === 'DIRECT_LOCK');
    const hop1 = graph.nodes.filter((n) => n.role === 'FK_CASCADE' && n.hopDistance === 1);
    const hop2Plus = graph.nodes.filter((n) => n.role === 'FK_CASCADE' && n.hopDistance >= 2);
    const otherSafe = graph.nodes.filter(
      (n) => isQuiet(n) && !upstreamSafeParents.has(n.table),
    );

    if (upstream.length > 0) columns.push(upstream);
    if (direct.length > 0) columns.push(direct);
    if (hop1.length > 0) columns.push(hop1);
    if (hop2Plus.length > 0) columns.push(hop2Plus);
    if (otherSafe.length > 0) {
      if (columns.length === 0 && otherSafe.length > 2) {
        // Topological FK depth layout when no table is directly locked (e.g. safe or dynamic DO $$)
        const depthByTable = new Map<string, number>();
        for (const n of otherSafe) depthByTable.set(n.table, 0);
        for (let pass = 0; pass < otherSafe.length; pass++) {
          for (const e of graph.edges) {
            const parentDepth = depthByTable.get(e.toTable);
            const childDepth = depthByTable.get(e.fromTable);
            if (parentDepth !== undefined && childDepth !== undefined && childDepth <= parentDepth) {
              depthByTable.set(e.fromTable, Math.min(3, parentDepth + 1));
            }
          }
        }
        const byDepth = new Map<number, CascadeNode[]>();
        for (const n of otherSafe) {
          const d = depthByTable.get(n.table) ?? 0;
          const bucket = byDepth.get(d) ?? [];
          bucket.push(n);
          byDepth.set(d, bucket);
        }
        for (const d of Array.from(byDepth.keys()).sort((a, b) => a - b)) {
          columns.push(byDepth.get(d)!);
        }
      } else {
        columns.push(otherSafe);
      }
    }

    if (columns.length === 0) {
      return {
        positions: new Map<string, PositionedNode>(),
        upstreamSafeParents,
        width: 640,
        height: 140,
      };
    }

    const maxRows = Math.max(...columns.map((c) => c.length));
    const width = Math.max(
      680,
      padX * 2 + columns.length * nodeW + (columns.length - 1) * colGap,
    );
    const height = Math.max(
      170,
      padY * 2 + maxRows * nodeH + (maxRows - 1) * rowGap,
    );

    const positions = new Map<string, PositionedNode>();
    columns.forEach((col, colIdx) => {
      // Barycenter sort against previous column to minimize edge crossings
      const orderedCol =
        colIdx === 0
          ? col
          : [...col].sort((a, b) => {
              const avgParentY = (tableName: string): number => {
                const parentYs: number[] = [];
                for (const e of graph.edges) {
                  if (e.fromTable === tableName) {
                    const p = positions.get(e.toTable);
                    if (p) parentYs.push(p.y);
                  } else if (e.toTable === tableName) {
                    const c = positions.get(e.fromTable);
                    if (c) parentYs.push(c.y);
                  }
                }
                if (parentYs.length === 0) return Number.MAX_SAFE_INTEGER;
                return parentYs.reduce((sum, v) => sum + v, 0) / parentYs.length;
              };
              const diff = avgParentY(a.table) - avgParentY(b.table);
              return diff !== 0 ? diff : a.table.localeCompare(b.table);
            });

      const colHeight = orderedCol.length * nodeH + (orderedCol.length - 1) * rowGap;
      const startY = Math.round((height - colHeight) / 2);
      const x = padX + colIdx * (nodeW + colGap);
      orderedCol.forEach((node, rowIdx) => {
        positions.set(node.table, {
          node,
          colIdx,
          x,
          y: startY + rowIdx * (nodeH + rowGap),
          w: nodeW,
          h: nodeH,
        });
      });
    });

    return { positions, upstreamSafeParents, width, height };
  }, [graph.nodes, graph.edges]);

  const activeNode =
    graph.nodes.find((n) => n.table === selectedTable) ??
    graph.nodes[0] ??
    null;

  if (graph.nodes.length === 0) {
    return (
      <div className="ls-graph-wrap">
        <div className="ls-banner">
          Run an audit or load the sample production outage migration to render the Foreign-Key Lock Cascade Graph.
        </div>
      </div>
    );
  }

  return (
    <div className="ls-graph-wrap">
      <div className="ls-graph-legend">
        <span className="ls-legend-item">
          <span className="ls-dot ls-dot-crimson" />
          ACCESS EXCLUSIVE (blocks reads + writes)
        </span>
        <span className="ls-legend-item">
          <span className="ls-dot ls-dot-amber" />
          FK Lock Queue / SHARE (blocks writes)
        </span>
        <span className="ls-legend-item">
          <span className="ls-dot ls-dot-green" />
          Online-Safe / CONCURRENTLY
        </span>
        {graph.nodes.some((n) => toneOf(n, mode) === 'neutral') && (
          <span className="ls-legend-item">
            <span className="ls-dot ls-dot-neutral" />
            Can't tell
          </span>
        )}
      </div>

      <svg
        width="100%"
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        role="img"
        aria-label={`PostgreSQL Foreign-Key Lock Cascade Graph (${mode === 'before' ? 'Original Migration' : 'After Expand-Contract Rewrite'})`}
        style={{ display: 'block', maxHeight: 280 }}
      >
        <defs>
          <marker
            id="ls-arrow-danger"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#E56910" />
          </marker>
          <marker
            id="ls-arrow-safe"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#22A06B" />
          </marker>
          <marker
            id="ls-arrow-neutral"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#8590A2" />
          </marker>
        </defs>

        {/* FK Edges */}
        {graph.edges.map((edge) => {
          const parentPos = layout.positions.get(edge.toTable);
          const childPos = layout.positions.get(edge.fromTable);
          if (!parentPos || !childPos) return null;

          const isCascadingNow = mode === 'before' && edge.cascadesLock;
          const isFixedNow = mode === 'after' && edge.cascadesLock;
          const stroke = isCascadingNow
            ? '#E56910'
            : isFixedNow
              ? '#22A06B'
              : '#9FADBC';
          const marker = isCascadingNow
            ? 'url(#ls-arrow-danger)'
            : isFixedNow
              ? 'url(#ls-arrow-safe)'
              : 'url(#ls-arrow-neutral)';

          let pathD: string;
          let labelX: number;
          let labelY: number;

          if (parentPos.colIdx === childPos.colIdx) {
            // Vertical connection between stacked nodes in same column
            const top = parentPos.y < childPos.y ? parentPos : childPos;
            const bottom = parentPos.y < childPos.y ? childPos : parentPos;
            const x = top.x + top.w / 2;
            const y1 = parentPos.y < childPos.y ? top.y + top.h : bottom.y;
            const y2 = parentPos.y < childPos.y ? bottom.y : top.y + top.h;
            pathD = `M ${x} ${y1} L ${x} ${y2}`;
            labelX = x;
            labelY = Math.round((y1 + y2) / 2);
          } else {
            const leftToRight = parentPos.x < childPos.x;
            const x1 = leftToRight ? parentPos.x + parentPos.w : parentPos.x;
            const y1 = parentPos.y + parentPos.h / 2;
            const x2 = leftToRight ? childPos.x : childPos.x + childPos.w;
            const y2 = childPos.y + childPos.h / 2;
            const midX = Math.round((x1 + x2) / 2);

            if (Math.abs(parentPos.colIdx - childPos.colIdx) > 1) {
              // Long hop across intermediate column: arc cleanly below nodes
              const arcY = layout.height - 10;
              pathD = `M ${x1} ${y1} Q ${midX} ${arcY}, ${x2} ${y2}`;
              labelX = midX;
              labelY = Math.round((y1 + y2) / 4 + arcY / 2);
            } else {
              pathD = `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`;
              labelX = midX;
              labelY = Math.round((y1 + y2) / 2);
            }
          }

          const shortCol =
            edge.fromColumn.length > 11
              ? `${edge.fromColumn.slice(0, 10)}..`
              : edge.fromColumn;

          return (
            <g key={edge.id}>
              <path
                d={pathD}
                fill="none"
                stroke={stroke}
                strokeWidth={isCascadingNow ? 2.2 : 1.5}
                strokeDasharray={isCascadingNow ? '5 3' : undefined}
                markerEnd={marker}
              />
              <rect
                x={labelX - 38}
                y={labelY - 8}
                width="76"
                height="16"
                rx="3"
                fill="var(--bg-canvas, #FFFFFF)"
                stroke={isCascadingNow ? 'var(--amber-border, #F5CD47)' : 'var(--border-subtle, #DFE1E6)'}
                strokeWidth="1"
              />
              <text
                x={labelX}
                y={labelY + 3}
                textAnchor="middle"
                fontSize="9.5"
                fontFamily="monospace"
                fill={isCascadingNow ? 'var(--amber-ink, #974F0C)' : 'var(--text-muted, #626F86)'}
              >
                {shortCol}
              </text>
            </g>
          );
        })}

        {/* Table Nodes */}
        {Array.from(layout.positions.values()).map(({ node, x, y, w, h }) => {
          const tone = toneOf(node, mode);
          const lockLabel = lockOf(node, mode);
          const colors = TONE_PALETTE[tone];
          const isSelected = activeNode?.table === node.table;
          const roleCaption =
            tone === 'neutral'
              ? "Can't tell"
              : mode === 'after'
                ? lockLabel === 'NONE'
                  ? 'Online (Unblocked)'
                  : 'Online Guarded'
                : node.role === 'DIRECT_LOCK'
                  ? 'Direct Lock'
                  : node.role === 'FK_CASCADE'
                    ? `FK Cascade (Hop ${node.hopDistance})`
                    : layout.upstreamSafeParents.has(node.table)
                      ? 'Upstream Parent'
                      : 'No Blocking Lock';

          return (
            <g
              key={node.table}
              role="button"
              tabIndex={0}
              aria-label={`Table ${node.table}, ${lockLabel}`}
              onClick={() => setSelectedTable(node.table)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setSelectedTable(node.table);
                }
              }}
              style={{ cursor: 'pointer' }}
            >
              <rect
                x={x}
                y={y}
                width={w}
                height={h}
                rx="7"
                fill={colors.fill}
                stroke={isSelected ? 'var(--accent-blue, #0C66E4)' : colors.stroke}
                strokeWidth={isSelected ? 2.4 : 1.5}
              />
              <text
                x={x + 11}
                y={y + 22}
                fontSize="12.5"
                fontWeight="700"
                fontFamily="monospace"
                fill="var(--text-primary, #172B4D)"
              >
                {node.table.length > 20 ? `${node.table.slice(0, 19)}..` : node.table}
              </text>
              <text x={x + 11} y={y + 39} fontSize="10.5" fill="var(--text-secondary, #44546F)">
                {roleCaption}
              </text>
              <rect
                x={x + 11}
                y={y + 47}
                width={w - 22}
                height="18"
                rx="3"
                fill={colors.badgeBg}
              />
              <text
                x={x + 18}
                y={y + 59.5}
                fontSize="9.5"
                fontWeight="700"
                fontFamily="monospace"
                fill={colors.badgeText}
              >
                {shortLockLabel(lockLabel)}
              </text>
            </g>
          );
        })}
      </svg>

      {activeNode && (
        <div className="ls-node-inspector" data-testid="graph-inspector">
          <div>
            <strong>{activeNode.table}</strong>:{' '}
            {mode === 'before' || activeNode.afterTone === 'neutral'
              ? activeNode.cascadeReason
              : activeNode.afterLock === 'NONE'
                ? 'Zero lock cascade after Expand-Contract split.'
                : activeNode.afterLock === 'SHARE UPDATE EXCLUSIVE'
                  ? briefLock
                    ? 'Reads and writes keep running. ACCESS EXCLUSIVE steps are brief, with a 2 second lock timeout.'
                    : 'Reduced to SHARE UPDATE EXCLUSIVE (allows concurrent SELECT, INSERT, UPDATE, and DELETE).'
                  : activeNode.afterTone === 'green'
                    ? `Still takes ${activeNode.afterLock}, but only for a moment, and it gives up if it can't get the lock within 2 seconds.`
                    : `Retains ${activeNode.afterLock} - manual DBA review or maintenance window required.`}
          </div>
          <span
            className={`ls-pill ls-pill-${toneOf(activeNode, mode)}`}
          >
            {lockOf(activeNode, mode)}
          </span>
        </div>
      )}
    </div>
  );
};
