/**
 * lib/graph-ring: where 图谱's neighbourhood picture (`components/graph/NeighbourhoodView`) puts its
 * nodes and their names, in the pixels the picture is shown at. Pure, so the one rule that matters
 * is a unit test: a name stands beside its node, on the side no line comes from
 * (docs/console/modules-design-2026-12-24.md 11.6 图谱). Every line runs from the centre to a node,
 * so a neighbour's name goes outward; the centre's own goes right or left of it, into a gap between
 * two lines. Up to six neighbours have their names straight above or under them, which leaves the ring
 * the width of the picture; more would run into each other there, and go to the side.
 */
export const NODE_R = 11;
export const CENTRE_R = 16;
/** Between a circle and its name. */
const GAP = 6;
/** Kept free above, under and beside the ring for the names. */
const ROOM_Y = 44;
/** From one name to the next above it, on the same side of the ring. */
const LINE = 14;
const EDGE = 8;
/** So many neighbours at most have their names above and under them, the ring as wide as this. */
const FEW = 6;
const FEW_R = 132;
/** A name to the right or left of the centre is clear of a line that leaves it at least this steep. */
const CLEAR = (17 * Math.PI) / 180;
/** …and steeper than this no node or neighbour's name is level with it either. */
const WIDE = (35 * Math.PI) / 180;

export interface RingLabel {
  readonly x: number;
  readonly y: number;
  readonly anchor: 'start' | 'middle' | 'end';
  /** The pixels the name may take before it is cut. */
  readonly room: number;
}

export interface RingPoint {
  readonly x: number;
  readonly y: number;
  /** Where the line from the centre ends: at the circle's edge, not under its mark. */
  readonly edge: { readonly x: number; readonly y: number };
  readonly label: RingLabel;
}

export interface RingLayout {
  readonly cx: number;
  readonly cy: number;
  readonly points: readonly RingPoint[];
  /** `null` when so many lines leave the centre that no side of it is free. */
  readonly centreLabel: RingLabel | null;
}

/** The smallest angle between direction `toward` and any of `angles`. */
function clearance(angles: readonly number[], toward: number): number {
  let least = Math.PI;
  for (const angle of angles) {
    const turn = Math.abs(Math.atan2(Math.sin(angle - toward), Math.cos(angle - toward)));
    least = Math.min(least, turn);
  }
  return least;
}

function ringAngles(count: number): readonly number[] {
  const step = (Math.PI * 2) / count;
  const from = (start: number) => Array.from({ length: count }, (_, i) => start + i * step);
  const top = from(-Math.PI / 2);
  if (Math.max(clearance(top, 0), clearance(top, Math.PI)) >= CLEAR) return top;
  // The first node at the top leaves no side of the centre free: turn the ring so that the right
  // side falls halfway between two lines.
  return from(step / 2);
}

/** Names near the top and bottom of a crowded ring are closer than a line of text: move the outer
 *  ones further out, away from the lines. */
function spread(points: readonly RingPoint[], cy: number): readonly RingPoint[] {
  const order = points
    .map((_, index) => index)
    .sort((a, b) => Math.abs((points[a]?.y ?? 0) - cy) - Math.abs((points[b]?.y ?? 0) - cy));
  const moved = new Map<number, RingLabel>();
  for (const half of [-1, 1]) {
    const last = { start: cy, end: cy };
    for (const index of order) {
      const point = points[index];
      if (point === undefined || (point.y < cy ? -1 : 1) !== half) continue;
      const { label } = point;
      const sides = label.anchor === 'middle' ? (['start', 'end'] as const) : [label.anchor];
      let { y } = label;
      for (const side of sides) {
        if (last[side] !== cy && (y - last[side]) * half < LINE) y = last[side] + half * LINE;
      }
      for (const side of sides) last[side] = y;
      if (y !== label.y) moved.set(index, { ...label, y });
    }
  }
  return points.map((point, index) => ({ ...point, label: moved.get(index) ?? point.label }));
}

export function ringLayout(count: number, width: number, height: number): RingLayout {
  const cx = width / 2;
  const cy = height / 2;
  const angles = count === 0 ? [] : ringAngles(count);
  // Room for a dozen letters beside the ring, unless the nodes would then touch each other.
  const wanted = Math.min(width / 2 - 106, height / 2 - ROOM_Y);
  const apart = count > 1 ? (NODE_R + 2) / Math.sin(Math.PI / count) : 0;
  const most = Math.min(width / 2 - NODE_R - EDGE, height / 2 - ROOM_Y);
  const few = count <= FEW;
  const r = few
    ? Math.min(FEW_R, width / 2 - 48, height / 2 - ROOM_Y)
    : Math.max(64, Math.min(most, Math.max(wanted, apart)));
  const points = angles.map((angle): RingPoint => {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const x = cx + cos * r;
    const y = cy + sin * r;
    const out = NODE_R + GAP;
    const edge = { x: cx + cos * (r - NODE_R), y: cy + sin * (r - NODE_R) };
    if (few || Math.abs(cos) < 0.1) {
      // Straight above or under its node, a line further out when its neighbours on the ring have
      // names close by.
      const away = out + (count > 8 ? 12 : 0);
      return {
        x,
        y,
        edge,
        label: {
          x,
          y: sin < 0 ? y - away : y + away + 9,
          anchor: 'middle',
          // Two at the same height share the width between them.
          room: Math.min(
            2 * (width / 2 - Math.abs(cos) * r - EDGE),
            Math.abs(cos) < 0.1 ? 180 : 2 * Math.abs(cos) * r - GAP,
          ),
        },
      };
    }
    const lx = x + cos * out;
    return {
      x,
      y,
      edge,
      label: {
        x: lx,
        y: y + sin * out + 4,
        anchor: cos > 0 ? 'start' : 'end',
        room: (cos > 0 ? width - lx : lx) - EDGE,
      },
    };
  });
  const right = clearance(angles, 0);
  const left = clearance(angles, Math.PI);
  const side = right >= CLEAR ? 1 : left >= CLEAR ? -1 : 0;
  return {
    cx,
    cy,
    points: few ? points : spread(points, cy),
    centreLabel:
      side === 0
        ? null
        : {
            x: cx + side * (CENTRE_R + GAP),
            y: cy + 4,
            anchor: side === 1 ? 'start' : 'end',
            room:
              (side === 1 ? right : left) >= WIDE
                ? width / 2 - CENTRE_R - GAP - EDGE
                : Math.max(60, r - CENTRE_R - GAP),
          },
  };
}

/** How wide `text` is at 12px, near enough to cut it: an ideograph is twice a letter. */
export function textWidth(text: string): number {
  let width = 0;
  for (const char of text) width += (char.codePointAt(0) ?? 0) > 0x2e7f ? 12 : 6.9;
  return width;
}

/** `text`, cut in the middle with 「…」 to what fits in `room` pixels: the names of one fleet start
 *  alike and differ at the end. */
export function clipToRoom(text: string, room: number): string {
  if (textWidth(text) <= room) return text;
  const chars = [...text];
  for (let kept = chars.length - 1; kept > 0; kept--) {
    const head = Math.ceil(kept / 2);
    const cut = `${chars.slice(0, head).join('')}…${chars.slice(chars.length - (kept - head)).join('')}`;
    if (textWidth(cut) <= room) return cut;
  }
  return '…';
}
