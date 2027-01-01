import type { ConflictWire, FactWire } from '@nexttime/shared';
import { type KeyboardEvent, useLayoutEffect, useRef, useState } from 'react';
import { shortId } from '../../lib/format.js';
import { type Freshness, freshnessLabel, freshnessOf } from '../../lib/graph-freshness.js';
import { CENTRE_R, NODE_R, type RingPoint, clipToRoom, ringLayout } from '../../lib/graph-ring.js';
import { neighbourId } from '../../lib/graph-view.js';
import { useT } from '../../lib/i18n.js';
import { infoTip } from '../../lib/info-tips.js';
import { ownEntry } from '../../lib/own.js';
import { InfoTip } from '../kit/info-tip.js';
import { useGraphObjects, useResolvedObjects } from './GraphObjectsContext.js';

export interface NeighbourhoodViewProps {
  readonly objectId: string;
  readonly objectName: string | undefined;
  readonly facts: readonly FactWire[];
  readonly asOf: number;
  readonly conflicts: ReadonlyMap<string, readonly ConflictWire[]>;
  readonly onFocus: (objectId: string) => void;
}

/** Neighbours drawn on the ring; the rest are counted in the centre. A ring of more is unreadable
 *  at this size — the list of Facts is the complete view. */
export const RING_MAX = 24;

/** The picture's size until it is measured (and where nothing measures it: a unit test). */
const UNMEASURED = { width: 440, height: 400 };

interface RingNode extends RingPoint {
  readonly id: string;
  /** Freshness tone of the strongest edge to this neighbour (danger > warn > neutral > ok). */
  readonly edgeTone: string;
  /** The worst freshness among the Facts to this neighbour — the node's mark and its name. */
  readonly edgeLabel: Freshness['label'];
  readonly edgeCount: number;
}

const TONE_RANK: Readonly<Record<string, number>> = { danger: 3, warn: 2, neutral: 1, ok: 0 };

/** Design review P2-10: colour is never the only carrier — each tone has its own mark inside the
 *  node (a neutral one is hollow, `styles/graph.css`) and its own edge stroke. */
const TONE_MARK: Readonly<Record<string, string>> = { ok: '✓', warn: '!', danger: '×' };

/**
 * components/graph/NeighbourhoodView (plan §5.7 "compact neighbourhood picture"): the focused
 * Object in the centre and up to `RING_MAX` distinct neighbours on a ring, one line per neighbour
 * coloured by the worst freshness among the Facts joining them — inline SVG and a fixed layout
 * (`lib/graph-ring.ts`: no name where a line passes), drawn at the size the card has, so its text
 * is the page's own 12px at every width. Each neighbour is a focusable `role="button"` group
 * (Enter / Space / click focuses it — the same action as its name in the list), so the picture is
 * a shortcut, never the only path (§5.9 principle 6). Colours come from `styles/graph.css` classes
 * over the semantic tokens; every node also carries its name and its mark.
 */
export function NeighbourhoodView({
  objectId,
  objectName,
  facts,
  asOf,
  conflicts,
  onFocus,
}: NeighbourhoodViewProps) {
  const t = useT();
  const { nameOf } = useGraphObjects();

  const byNeighbour = new Map<string, { tone: string; label: Freshness['label']; count: number }>();
  for (const fact of facts) {
    const other = neighbourId(fact, objectId);
    if (other === objectId) continue;
    const freshness = freshnessOf(
      {
        lastObservedAt: fact.lastObservedAt,
        supersededAt: fact.supersededAt,
        invalidatedAt: fact.invalidatedAt,
        invalidationReason: fact.invalidationReason,
        epistemicStatus: fact.epistemicStatus,
        inConflict: (conflicts.get(fact.id)?.length ?? 0) > 0,
      },
      asOf,
    );
    const { tone } = freshness;
    const current = byNeighbour.get(other);
    if (!current) byNeighbour.set(other, { tone, label: freshness.label, count: 1 });
    else {
      current.count += 1;
      if ((ownEntry(TONE_RANK, tone) ?? 0) > (ownEntry(TONE_RANK, current.tone) ?? 0)) {
        current.tone = tone;
        current.label = freshness.label;
      }
    }
  }
  const all = [...byNeighbour.entries()];
  const shown = all.slice(0, RING_MAX);
  const overflow = all.length - shown.length;
  useResolvedObjects(shown.map(([id]) => id));
  const frame = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(UNMEASURED);
  useLayoutEffect(() => {
    const element = frame.current;
    if (element === null || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = element;
      if (width === 0 || height === 0) return;
      setSize((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const ring = ringLayout(shown.length, size.width, size.height);
  const nodes: RingNode[] = ring.points.flatMap((point, index) => {
    const entry = shown[index];
    if (entry === undefined) return [];
    const [id, edge] = entry;
    return [{ ...point, id, edgeTone: edge.tone, edgeLabel: edge.label, edgeCount: edge.count }];
  });
  const freshnessTip = infoTip('graphFreshness', t);
  const conflicted = all.some(([, edge]) => edge.tone === 'danger');

  function onNodeKey(event: KeyboardEvent<SVGGElement>, id: string): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onFocus(id);
    }
  }

  const centreLabel = objectName ?? shortId(objectId);
  const neighbourCount = all.length;
  const neighbourLabelZh = `${centreLabel} 与 ${neighbourCount} 个邻居`;
  const neighbourLabelEn = `${centreLabel} with ${neighbourCount} neighbours`;
  return (
    <figure className="graph-picture" data-testid="graph-picture">
      <div className="graph-picture-frame" ref={frame}>
        <svg
          className="graph-svg"
          viewBox={`0 0 ${size.width} ${size.height}`}
          // biome-ignore lint/a11y/useSemanticElements: an SVG element; `img` would hide the nodes inside it, which are controls.
          role="group"
          aria-label={t(neighbourLabelZh, neighbourLabelEn)}
        >
          {nodes.map((node) => (
            <line
              key={`edge-${node.id}`}
              className={`graph-edge graph-edge-${node.edgeTone}`}
              x1={ring.cx}
              y1={ring.cy}
              x2={node.edge.x}
              y2={node.edge.y}
            />
          ))}
          <g className="graph-node graph-node-centre" data-testid="graph-node-centre">
            <title>{centreLabel}</title>
            <circle cx={ring.cx} cy={ring.cy} r={CENTRE_R} />
            {ring.centreLabel !== null ? (
              <text
                x={ring.centreLabel.x}
                y={ring.centreLabel.y}
                textAnchor={ring.centreLabel.anchor}
                className="graph-node-label"
              >
                {clipToRoom(centreLabel, ring.centreLabel.room)}
              </text>
            ) : null}
            {overflow > 0 ? (
              <text x={ring.cx} y={ring.cy + 4} textAnchor="middle" className="graph-node-overflow">
                +{overflow}
              </text>
            ) : null}
          </g>
          {nodes.map((node) => {
            const name = nameOf(node.id);
            const label = name ?? shortId(node.id);
            const freshness = freshnessLabel(node.edgeLabel, t);
            const mark = ownEntry(TONE_MARK, node.edgeTone);
            return (
              <g
                key={node.id}
                className={`graph-node graph-node-${node.edgeTone}${name === undefined ? ' graph-node-bare' : ''}`}
                // biome-ignore lint/a11y/useSemanticElements: an SVG node cannot be a <button>; the group carries role / tabIndex / Enter+Space itself, and the same action is a real link in the list beside it.
                role="button"
                tabIndex={0}
                aria-label={t(
                  `聚焦 ${label}（${freshness}，${node.edgeCount} 条事实）`,
                  `Focus ${label} (${freshness}, ${node.edgeCount} facts)`,
                )}
                data-freshness={node.edgeTone}
                data-testid="graph-node"
                data-object-id={node.id}
                onClick={() => onFocus(node.id)}
                onKeyDown={(event) => onNodeKey(event, node.id)}
              >
                <title>
                  {t(
                    `${label} · ${freshness} · ${node.edgeCount} 条事实`,
                    `${label} · ${freshness} · ${node.edgeCount} facts`,
                  )}
                </title>
                <circle cx={node.x} cy={node.y} r={NODE_R} />
                {mark !== undefined ? (
                  <text x={node.x} y={node.y + 4} textAnchor="middle" className="graph-node-mark">
                    {mark}
                  </text>
                ) : null}
                <text
                  x={node.label.x}
                  y={node.label.y}
                  textAnchor={node.label.anchor}
                  className="graph-node-label"
                >
                  {clipToRoom(label, node.label.room)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      {/* One line a neighbour, in the worst freshness among its Facts; the stroke says it without
          the colour. */}
      <figcaption className="graph-picture-key">
        <span>{t('实线 新鲜', 'Solid: fresh')}</span>
        <span>{t('点线 陈旧', 'Dotted: aging')}</span>
        <span className="with-info-tip">
          {t('虚线 无观测', 'Dashed: no observation')}
          <InfoTip topic={freshnessTip.topic}>{freshnessTip.text}</InfoTip>
        </span>
        {conflicted ? <span>{t('粗线 冲突', 'Heavy: conflict')}</span> : null}
        {overflow > 0 ? (
          <span>
            {t(
              `另有 ${overflow} 个没有画出，都在事实列表里`,
              `${overflow} more are in the list of Facts only`,
            )}
          </span>
        ) : null}
      </figcaption>
    </figure>
  );
}
