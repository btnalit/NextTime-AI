import { type KeyboardEvent, useRef } from 'react';

/**
 * components/kit/daily-bars (CB8-2, C-029 / C-031): one column a day, from the earliest day on the
 * left to the latest on the right — the data panel's column chart. One series, so one colour
 * (`--chart-1`) and no legend: the caller's heading says what is drawn. It draws only the figures
 * it is handed; it never fetches.
 *
 * Marks follow the data-panel board: a column is at most 24px wide with a 4px rounded top and a
 * square foot on one baseline, 2px of surface between neighbours, three hairline gridlines (zero,
 * half, the top) whose numbers are in the text ink, never the series colour. A day at zero draws
 * nothing above the baseline but keeps its place and its hit area.
 *
 * Every column is a button named with the caller's full reading of that day (`description`), in a
 * toolbar named for what the columns are; the chart is one tab stop: the latest day takes it, arrow keys, Home and End move along the days.
 * Hover and focus report the day through `onActiveChange`; the caller shows the figures
 * (its readout), so what the pointer finds is also what the keyboard finds, and nothing is only in
 * a tooltip. The caller also keeps the table of every day, the view without a chart.
 */

export interface DailyBar {
  /** The day (`YYYY-MM-DD`), unique across the bars. */
  readonly key: string;
  /** The column's height, ≥ 0, in the caller's unit. */
  readonly value: number;
  /** The day as the axis writes it under the first and the last column (「12/03」). */
  readonly tick: string;
  /** The day and its figures in one sentence — the column's accessible name. */
  readonly description: string;
}

export interface DailyBarsProps {
  readonly bars: readonly DailyBar[];
  /** What the columns are (「每天的费用」): the group's accessible name. */
  readonly label: string;
  /** A gridline's number (`$4`, 「1,000 次」). */
  readonly formatTick: (value: number) => string;
  /** The day the caller is showing in its readout; that column is marked. */
  readonly active?: string | null;
  readonly onActiveChange?: (key: string | null) => void;
  /** The figure's; the gridline numbers take `<testId>-ticks`, the axis `<testId>-axis`. */
  readonly testId?: string;
}

const NICE_STEPS = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10] as const;

/** The top of the scale: the smallest clean number (1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6 or 8 times a
 *  power of ten) at or above `max`, so its half is clean too. 0 for nothing to draw. */
export function niceCeiling(max: number): number {
  if (!(max > 0) || !Number.isFinite(max)) return 0;
  const magnitude = 10 ** Math.floor(Math.log10(max));
  const scaled = max / magnitude;
  // A float a hair over a step (3.0000000000000004) still lands on it.
  const step = NICE_STEPS.find((candidate) => candidate >= scaled - 1e-9) ?? 10;
  return Number((step * magnitude).toPrecision(12));
}

export function DailyBars({
  bars,
  label,
  formatTick,
  active,
  onActiveChange,
  testId,
}: DailyBarsProps) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const top = niceCeiling(Math.max(0, ...bars.map((b) => b.value)));
  const ticks = top > 0 ? [top, top / 2, 0] : [0];
  const activeIndex = bars.findIndex((b) => b.key === active);
  // The latest day holds the one tab stop, unless the caller holds another.
  const stop = activeIndex >= 0 ? activeIndex : bars.length - 1;

  function move(index: number): void {
    const target = Math.min(bars.length - 1, Math.max(0, index));
    refs.current[target]?.focus();
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const next =
      event.key === 'ArrowLeft' || event.key === 'ArrowDown'
        ? index - 1
        : event.key === 'ArrowRight' || event.key === 'ArrowUp'
          ? index + 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? bars.length - 1
              : null;
    if (next === null) return;
    event.preventDefault();
    move(next);
  }

  const first = bars[0];
  const last = bars.at(-1);
  return (
    <figure className="dp-bars" data-testid={testId}>
      <div className="dp-bars-plot">
        <div
          className="dp-bars-grid"
          aria-hidden="true"
          data-testid={testId ? `${testId}-ticks` : undefined}
        >
          {ticks.map((tick) => (
            <span key={tick} className="dp-bars-gridline" style={{ bottom: `${pct(tick, top)}%` }}>
              <span className="dp-bars-tick">{formatTick(tick)}</span>
            </span>
          ))}
        </div>
        <div
          className="dp-bars-cols"
          role="toolbar"
          aria-label={label}
          style={{ gridTemplateColumns: `repeat(${Math.max(1, bars.length)}, minmax(0, 1fr))` }}
        >
          {bars.map((bar, index) => {
            const height = pct(bar.value, top);
            return (
              <button
                key={bar.key}
                ref={(el) => {
                  refs.current[index] = el;
                }}
                type="button"
                className="dp-bar"
                aria-label={bar.description}
                tabIndex={index === stop ? 0 : -1}
                data-active={bar.key === active ? 'true' : undefined}
                onMouseEnter={() => onActiveChange?.(bar.key)}
                onMouseLeave={() => onActiveChange?.(null)}
                onFocus={() => onActiveChange?.(bar.key)}
                onBlur={() => onActiveChange?.(null)}
                onKeyDown={(event) => onKeyDown(event, index)}
              >
                {height > 0 ? (
                  <span className="dp-bar-fill" style={{ height: `${height}%` }} />
                ) : null}
              </button>
            );
          })}
        </div>
      </div>
      <div
        className="dp-bars-axis"
        aria-hidden="true"
        data-testid={testId ? `${testId}-axis` : undefined}
      >
        {/* A `<time>` each: the days move with the real clock, so the screenshot gate masks them
         *  (e2e/lib/determinism.ts MASK_SELECTORS). */}
        {first ? <time dateTime={first.key}>{first.tick}</time> : null}
        {last && last !== first ? <time dateTime={last.key}>{last.tick}</time> : null}
      </div>
    </figure>
  );
}

function pct(value: number, top: number): number {
  if (!(top > 0)) return 0;
  return Number(((Math.min(value, top) / top) * 100).toFixed(4));
}
