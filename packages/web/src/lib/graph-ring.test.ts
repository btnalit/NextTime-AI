import { describe, expect, it } from 'vitest';
import {
  CENTRE_R,
  NODE_R,
  type RingLabel,
  clipToRoom,
  ringLayout,
  textWidth,
} from './graph-ring.js';

/** The box a name takes: its whole room, a line of 12px text high. */
function box(label: RingLabel, width: number) {
  const left =
    label.anchor === 'start'
      ? label.x
      : label.anchor === 'end'
        ? label.x - width
        : label.x - width / 2;
  return { left, right: left + width, top: label.y - 9, bottom: label.y + 3 };
}

/** Whether the line from (x1, y1) to (x2, y2) passes through the box, by walking along it. */
function crosses(
  line: { x1: number; y1: number; x2: number; y2: number },
  b: ReturnType<typeof box>,
): boolean {
  for (let i = 0; i <= 400; i += 1) {
    const x = line.x1 + ((line.x2 - line.x1) * i) / 400;
    const y = line.y1 + ((line.y2 - line.y1) * i) / 400;
    if (x > b.left && x < b.right && y > b.top && y < b.bottom) return true;
  }
  return false;
}

const SIZES = [
  [286, 360],
  [374, 420],
  [330, 360],
  [780, 420],
] as const;

describe('ringLayout', () => {
  it('puts no name where a line passes, for every ring the picture draws', () => {
    for (const [width, height] of SIZES) {
      for (let count = 1; count <= 24; count += 1) {
        const ring = ringLayout(count, width, height);
        const lines = ring.points.map((p) => ({ x1: ring.cx, y1: ring.cy, x2: p.x, y2: p.y }));
        const names = ring.points.map((p) =>
          box(p.label, count <= 6 ? p.label.room : Math.min(p.label.room, 80)),
        );
        if (ring.centreLabel) names.push(box(ring.centreLabel, 45));
        for (const name of names) {
          for (const line of lines) {
            expect(crosses(line, name), `${count} neighbours at ${width}px`).toBe(false);
          }
        }
      }
    }
  });

  it('leaves a line of text between two names on the same side', () => {
    for (const [width, height] of SIZES) {
      for (let count = 2; count <= 24; count += 1) {
        const labels = ringLayout(count, width, height).points.map((p) => p.label);
        for (const side of ['start', 'end'] as const) {
          const ys = labels
            .filter((l) => l.anchor === side || l.anchor === 'middle')
            .map((l) => l.y);
          ys.sort((a, b) => a - b);
          // Above and under their nodes, names at one height stand side by side (the next test).
          if (count <= 6) continue;
          for (let i = 1; i < ys.length; i += 1) {
            expect((ys[i] ?? 0) - (ys[i - 1] ?? 0), `${count} at ${width}px`).toBeGreaterThan(11.9);
          }
        }
      }
    }
  });

  it('has room beside each other for the names above and under a small ring, and for a real name', () => {
    for (const [width, height] of SIZES) {
      for (let count = 1; count <= 6; count += 1) {
        const ring = ringLayout(count, width, height);
        const names = ring.points.map((p) => box(p.label, p.label.room));
        // Every name as far from its node as the next one's.
        for (const p of ring.points) {
          expect(Math.abs(p.label.y - 4 - p.y), `${count} at ${width}px`).toBeLessThan(24);
        }
        for (const [i, a] of names.entries()) {
          expect(a.right - a.left, `${count} at ${width}px`).toBeGreaterThan(72);
          for (const [j, b] of names.entries()) {
            const apart =
              a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
            expect(i === j || apart, `${count} at ${width}px`).toBe(true);
            const node = ring.points[j];
            // Nor does it lie on another neighbour's circle.
            if (node && i !== j) {
              const dx = Math.max(a.left - node.x, 0, node.x - a.right);
              const dy = Math.max(a.top - node.y, 0, node.y - a.bottom);
              expect(Math.hypot(dx, dy), `${count} at ${width}px`).toBeGreaterThan(NODE_R);
            }
          }
        }
      }
    }
  });

  it('keeps every node and name inside the picture, and no two nodes touching', () => {
    for (const [width, height] of SIZES) {
      for (let count = 1; count <= 24; count += 1) {
        const ring = ringLayout(count, width, height);
        for (const [i, p] of ring.points.entries()) {
          const name = box(p.label, p.label.room);
          expect(name.left).toBeGreaterThanOrEqual(0);
          expect(name.right).toBeLessThanOrEqual(width);
          expect(name.top).toBeGreaterThanOrEqual(0);
          expect(name.bottom).toBeLessThanOrEqual(height);
          const next = ring.points[(i + 1) % count];
          if (count > 1 && next) {
            expect(Math.hypot(next.x - p.x, next.y - p.y)).toBeGreaterThan(2 * NODE_R);
          }
        }
      }
    }
  });

  it('names the centre beside it while a side is free, and leaves it to the page when none is', () => {
    const five = ringLayout(5, 440, 400);
    expect(five.centreLabel).toMatchObject({ x: 220 + CENTRE_R + 6, anchor: 'start' });
    // The first neighbour stands at the top, as the design draws it.
    expect(five.points[0]?.x).toBeCloseTo(220);
    expect(ringLayout(4, 440, 400).centreLabel).not.toBeNull();
    expect(ringLayout(24, 440, 400).centreLabel).toBeNull();
    expect(ringLayout(0, 440, 400)).toMatchObject({ points: [], centreLabel: { anchor: 'start' } });
  });
});

describe('clipToRoom', () => {
  it('cuts a name to its room, an ideograph taking twice a letter', () => {
    expect(clipToRoom('billing-sync', 90)).toBe('billing-sync');
    const cut = clipToRoom('supervisor-of-many-workers', 90);
    // Cut in the middle: what tells one of a fleet from the next is at the end.
    expect(cut).toBe('superv…orkers');
    expect(textWidth(cut)).toBeLessThanOrEqual(90);
    expect(clipToRoom('故障排查员的工作台', 60)).toBe('故障…作台');
    expect(clipToRoom('web', 5)).toBe('…');
  });
});
