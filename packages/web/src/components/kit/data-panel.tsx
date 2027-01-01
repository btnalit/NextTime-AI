import type { ReactNode } from 'react';
import { useT } from '../../lib/i18n.js';
import type { Tone } from '../../lib/status-tone.js';

/**
 * components/kit/data-panel: the data-panel pieces of the console redesign's data-panel board
 * (round 4, 2026-12-02) — `Ring`, `StatusStrip`, `Meter`, `Wells` and `StatTile`. They draw only what the
 * caller already read from a capability; none of them fetch, and none invents a figure (a delta
 * line needs a baseline the kernel gives, so there is no `delta` prop until one exists — C-033).
 *
 * Colour follows the board's rules: a status (running, waiting, done) wears its governance tone and
 * is always named in text next to it; a series in a meter wears `--chart-1…5` in a fixed order;
 * what is left (the part of a meter that is not used) is the hatched track, never a second colour.
 * Text never takes a series colour.
 */

/** A series slot (`--chart-<n>`), in the palette's fixed order. */
export type ChartSeries = 1 | 2 | 3 | 4 | 5;

const TONE_STROKE: Readonly<Record<Tone, string>> = {
  neutral: 'var(--muted)',
  ok: 'var(--ok)',
  warn: 'var(--warn)',
  danger: 'var(--danger)',
  info: 'var(--info)',
  accent: 'var(--accent)',
  observe: 'var(--observe)',
};

export interface RingProps {
  /** How much of the ring is drawn: `value / total`, clamped to 0…1. `total` 0 draws none. */
  readonly value: number;
  readonly total: number;
  /** What sits in the middle — usually the count, or 「3/5」. */
  readonly children?: ReactNode;
  /** 32 for a status-strip cell, 56 for a standalone progress ring. */
  readonly size?: 32 | 56;
  /** The arc's colour: a status tone, or a series slot. */
  readonly tone?: Tone;
  readonly series?: ChartSeries;
}

/** A small donut: the arc is a share, the middle says the number. Decorative to assistive
 *  technology — the caller says the same thing in text (a status strip cell's label, a heading). */
export function Ring({ value, total, children, size = 32, tone = 'info', series }: RingProps) {
  const stroke = size === 56 ? 5 : 3;
  const radius = size / 2 - stroke / 2 - 0.5;
  const circumference = 2 * Math.PI * radius;
  const share = total > 0 ? Math.min(1, Math.max(0, value / total)) : 0;
  const color = series !== undefined ? `var(--chart-${series})` : TONE_STROKE[tone];
  return (
    <span className={`dp-ring dp-ring-${size}`} aria-hidden="true">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="var(--surface-3)"
          strokeWidth={stroke}
        />
        {share > 0 ? (
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke={color}
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={`${share * circumference} ${circumference}`}
          />
        ) : null}
      </svg>
      {children !== undefined ? <span className="dp-ring-value">{children}</span> : null}
    </span>
  );
}

export interface StatusStripItem {
  readonly key: string;
  /** The status in words — always shown; the count's colour never carries it alone. */
  readonly label: string;
  readonly count: number;
  readonly tone: Tone;
  /** One short line under the label (the earliest one's time, who it waits on). */
  readonly sub?: ReactNode;
  /** Opens the list filtered to this status. */
  readonly href?: string;
}

export interface StatusStripProps {
  readonly items: readonly StatusStripItem[];
  /** Names the strip for assistive technology (「我的任务」). */
  readonly label: string;
  readonly testId?: string;
}

/** A status that asks something of the reader: its count takes the tone, while there is any. */
const ASKING: ReadonlySet<Tone> = new Set<Tone>(['warn', 'danger']);

/**
 * Three to five statuses in a row of filled cells, each its count and its name. Read as a list:
 * 「3 进行中」.
 */
export function StatusStrip({ items, label, testId }: StatusStripProps) {
  return (
    <ul className="dp-strip" aria-label={label} data-testid={testId}>
      {items.map((item) => {
        const body = (
          <>
            <span
              className="dp-strip-count"
              {...(item.count > 0 && ASKING.has(item.tone) ? { 'data-tone': item.tone } : {})}
            >
              {item.count}
            </span>
            <span className="dp-strip-text">
              <span className="dp-strip-label">{item.label}</span>
              {item.sub !== undefined ? <span className="dp-strip-sub">{item.sub}</span> : null}
            </span>
          </>
        );
        return (
          <li key={item.key} className="dp-strip-cell" data-status={item.key}>
            {item.href !== undefined ? (
              <a href={item.href} className="dp-strip-link">
                {body}
              </a>
            ) : (
              <span className="dp-strip-link">{body}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export interface MeterSegment {
  readonly key: string;
  readonly label: string;
  readonly value: number;
  /** The reading written above the segment after its percentage (「925 万」, 「$23.0」). */
  readonly display?: string;
  readonly series: ChartSeries;
}

export interface MeterProps {
  readonly segments: readonly MeterSegment[];
  /** What is left — drawn hatched, labelled like a segment (「剩余」). */
  readonly rest?: { readonly label: string; readonly value: number; readonly display?: string };
  /** Names the whole meter for assistive technology; the readings are read after it. */
  readonly label: string;
  readonly testId?: string;
}

/**
 * A split bar: the readings sit above their segment (percentage, then the absolute figure), a
 * hairline marks where each starts, 2px of surface separates the fills, and a legend under the bar
 * names every segment, so identity is never colour alone.
 */
export function Meter({ segments, rest, label, testId }: MeterProps) {
  const parts = [
    ...segments.map((segment) => ({ ...segment, rest: false })),
    ...(rest !== undefined && rest.value > 0
      ? [{ key: '__rest', series: 1 as ChartSeries, ...rest, rest: true }]
      : []),
  ];
  const total = parts.reduce((sum, part) => sum + part.value, 0);
  const share = (value: number) => (total > 0 ? (value / total) * 100 : 0);
  const reading = (part: (typeof parts)[number]) =>
    `${Math.round(share(part.value))}%${part.display !== undefined ? ` ${part.display}` : ''}`;
  return (
    <figure className="dp-meter" data-testid={testId}>
      <figcaption className="visually-hidden">
        {label}: {parts.map((part) => `${part.label} ${reading(part)}`).join('; ')}
      </figcaption>
      <div className="dp-meter-readings" aria-hidden="true">
        {parts.map((part) => (
          <span
            key={part.key}
            className={`dp-meter-reading${part.rest ? '' : ` dp-series-${part.series}`}`}
            style={{ flexBasis: `${share(part.value)}%` }}
          >
            <b>{Math.round(share(part.value))}%</b>
            {part.display !== undefined ? <small>{part.display}</small> : null}
          </span>
        ))}
      </div>
      <div className="dp-meter-bar" aria-hidden="true">
        {parts.map((part) => (
          <span
            key={part.key}
            className={part.rest ? 'dp-meter-rest' : `dp-meter-fill dp-series-${part.series}`}
            style={{ flexBasis: `${share(part.value)}%` }}
          />
        ))}
      </div>
      <div className="dp-legend" aria-hidden="true">
        {parts.map((part) => (
          <span key={part.key}>
            <i className={part.rest ? 'dp-swatch-rest' : `dp-swatch dp-series-${part.series}`} />
            {part.label}
          </span>
        ))}
      </div>
    </figure>
  );
}

export interface WellItem {
  readonly key: string;
  readonly label: string;
  readonly value: ReactNode;
  /** One line qualifying the value. */
  readonly sub?: ReactNode;
  /** The cell's; its value and qualifying line take `<testId>-value` and `<testId>-sub`. */
  readonly testId?: string;
}

/** The board's 「浅底块」: a few figures inside a card, each its name over its value on a light
 *  fill — for facts that are read, not opened. */
export function Wells({
  items,
  testId,
}: { readonly items: readonly WellItem[]; readonly testId?: string }) {
  return (
    <dl className="dp-wells" data-testid={testId}>
      {items.map((item) => (
        <div key={item.key} className="dp-well" data-testid={item.testId}>
          <dt>{item.label}</dt>
          <dd
            className="dp-well-value"
            data-testid={item.testId ? `${item.testId}-value` : undefined}
          >
            {item.value}
          </dd>
          {item.sub !== undefined ? (
            <dd
              className="dp-well-sub"
              data-testid={item.testId ? `${item.testId}-sub` : undefined}
            >
              {item.sub}
            </dd>
          ) : null}
        </div>
      ))}
    </dl>
  );
}

/** The decorative icon-tile hues (`--deco-*`): a category, never good or bad. */
export type StatTileDeco = 'blue' | 'violet' | 'pink' | 'cyan' | 'indigo';

export interface StatTileProps {
  /** 13px label; a term that needs explaining gets its 「!」 from the caller (`labelAddon`). */
  readonly label: string;
  readonly labelAddon?: ReactNode;
  /** The figure, 30px tabular. */
  readonly value: ReactNode;
  /** A unit after the figure, in grey (「个」, 「次」). */
  readonly unit?: string;
  /** One line of context from the same read (「跨全部工作区」) — never a made-up delta. */
  readonly sub?: ReactNode;
  /** The top-right icon tile: the caller's icon element and its hue. */
  readonly icon?: ReactNode;
  readonly deco?: StatTileDeco;
  /** The whole tile is a link to the list behind the number. */
  readonly href?: string;
  /** The tile's; its figure and context line take `<testId>-value` and `<testId>-sub`. */
  readonly testId?: string;
}

/** A labelled figure: label, the number, one line of context, an icon tile top right. */
export function StatTile({
  label,
  labelAddon,
  value,
  unit,
  sub,
  icon,
  deco = 'blue',
  href,
  testId,
}: StatTileProps) {
  const body = (
    <>
      <span className="dp-tile-label">
        {label}
        {labelAddon}
      </span>
      <span className="dp-tile-value" data-testid={testId ? `${testId}-value` : undefined}>
        {value}
        {unit !== undefined ? <small>{unit}</small> : null}
      </span>
      {sub !== undefined ? (
        <span className="dp-tile-sub" data-testid={testId ? `${testId}-sub` : undefined}>
          {sub}
        </span>
      ) : null}
      {icon !== undefined ? (
        <span className={`dp-tile-icon dp-deco-${deco}`} aria-hidden="true">
          {icon}
        </span>
      ) : null}
    </>
  );
  return href !== undefined ? (
    <a href={href} className="dp-tile dp-tile-link" data-testid={testId}>
      {body}
    </a>
  ) : (
    <div className="dp-tile" data-testid={testId}>
      {body}
    </div>
  );
}
