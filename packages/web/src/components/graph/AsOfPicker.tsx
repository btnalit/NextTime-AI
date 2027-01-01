import { useId, useState } from 'react';
import { formatDateTime } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { Button } from '../kit/button.js';
import { Icon } from '../kit/icon.js';
import { Popover, PopoverContent, PopoverTrigger } from '../kit/popover.js';
import { Select } from '../kit/select.js';

export interface AsOfPickerProps {
  /** The instant on show (ISO): the reader's, or now. */
  readonly at: string;
  /** When the Object was first written: the months offered start there. */
  readonly since: string;
  readonly onPick: (iso: string) => void;
}

const HOUR = 3_600_000;
const PRESETS = [
  { ago: HOUR, zh: '1 小时前', en: '1 hour ago' },
  { ago: 24 * HOUR, zh: '昨天这时', en: 'This time yesterday' },
  { ago: 7 * 24 * HOUR, zh: '7 天前', en: '7 days ago' },
] as const;

const pad = (n: number) => String(n).padStart(2, '0');
const upTo = (count: number, from = 0) => Array.from({ length: count }, (_, i) => i + from);

/** `2026-12` from the month `since` falls in to this one, the newest first. */
export function monthsSince(since: number, now: number): readonly string[] {
  const first = new Date(Math.min(since, now));
  const months: string[] = [];
  const at = new Date(now);
  at.setDate(1);
  while (
    at.getFullYear() * 12 + at.getMonth() >= first.getFullYear() * 12 + first.getMonth() &&
    months.length < 240
  ) {
    months.push(`${at.getFullYear()}-${pad(at.getMonth() + 1)}`);
    at.setMonth(at.getMonth() - 1);
  }
  return months;
}

function partsOf(iso: string) {
  const at = new Date(iso);
  return {
    month: `${at.getFullYear()}-${pad(at.getMonth() + 1)}`,
    day: at.getDate(),
    hour: at.getHours(),
    minute: at.getMinutes(),
  };
}

/**
 * components/graph/AsOfPicker (docs/console/modules-design-2026-12-24.md 11.6 图谱): 「看某个
 * 时刻…」, folded into one button. The browser's own date field follows the system's language, not
 * the console's (audit G3), so the instant is picked from plain lists; the three that are asked for
 * most are one press.
 */
export function AsOfPicker({ at, since, onPick }: AsOfPickerProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="secondary" size="s" data-testid="graph-as-of">
          <Icon name="history" />
          {t('看某个时刻…', 'View as of…')}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-96 max-w-[calc(100vw-24px)] p-4"
        aria-label={t('看某个时刻', 'View as of')}
        data-testid="graph-as-of-picker"
      >
        {/* Mounted with the popover, so it opens on the instant now on show. */}
        <AsOfForm
          at={at}
          since={since}
          onPick={(iso) => {
            setOpen(false);
            onPick(iso);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

function AsOfForm({ at, since, onPick }: AsOfPickerProps) {
  const t = useT();
  const id = useId();
  const [now] = useState(() => Date.now());
  const [parts, setParts] = useState(() => partsOf(at));
  const sinceMs = Date.parse(since);
  const months = monthsSince(sinceMs, now);
  const [year = 0, month = 1] = parts.month.split('-').map(Number);
  const days = new Date(year, month, 0).getDate();
  const day = Math.min(parts.day, days);
  const chosen = new Date(year, month - 1, day, parts.hour, parts.minute);
  const future = chosen.getTime() > now;
  const earlier = !future && chosen.getTime() < Math.floor(sinceMs / 60_000) * 60_000;
  const noteId = `${id}-note`;
  return (
    <form
      className="graph-as-of-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!future) onPick(chosen.toISOString());
      }}
    >
      <p className="graph-as-of-lead">
        {t(
          '把对象和事实换成那个时刻的样子。',
          'Shows the Object and its Facts as they stood at that instant.',
        )}
      </p>
      <div className="graph-as-of-presets">
        {PRESETS.filter((preset) => now - preset.ago >= sinceMs).map((preset) => (
          <Button
            key={preset.ago}
            variant="secondary"
            size="s"
            onClick={() => onPick(new Date(now - preset.ago).toISOString())}
          >
            {t(preset.zh, preset.en)}
          </Button>
        ))}
      </div>
      <div className="graph-as-of-fields">
        <Select
          id={`${id}-month`}
          label={t('年月', 'Month')}
          value={parts.month}
          onChange={(event) => setParts({ ...parts, month: event.target.value })}
        >
          {(months.includes(parts.month) ? months : [...months, parts.month]).map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </Select>
        <Select
          id={`${id}-day`}
          label={t('日', 'Day')}
          value={day}
          onChange={(event) => setParts({ ...parts, day: Number(event.target.value) })}
        >
          {upTo(days, 1).map((value) => (
            <option key={value} value={value}>
              {pad(value)}
            </option>
          ))}
        </Select>
        <Select
          id={`${id}-hour`}
          label={t('时', 'Hour')}
          value={parts.hour}
          onChange={(event) => setParts({ ...parts, hour: Number(event.target.value) })}
        >
          {upTo(24).map((value) => (
            <option key={value} value={value}>
              {pad(value)}
            </option>
          ))}
        </Select>
        <Select
          id={`${id}-minute`}
          label={t('分', 'Minute')}
          value={parts.minute}
          onChange={(event) => setParts({ ...parts, minute: Number(event.target.value) })}
        >
          {upTo(60).map((value) => (
            <option key={value} value={value}>
              {pad(value)}
            </option>
          ))}
        </Select>
      </div>
      <p
        className={future ? 'field-hint text-danger' : 'field-hint'}
        id={noteId}
        aria-live="polite"
        data-testid="graph-as-of-note"
      >
        {future
          ? t('这个时刻还没到，往前选。', 'That instant is still ahead. Pick an earlier one.')
          : earlier
            ? t(
                `平台在 ${formatDateTime(since)} 才第一次记下它，更早没有事实。`,
                `The platform first recorded it at ${formatDateTime(since)}; there are no Facts before that.`,
              )
            : formatDateTime(chosen.toISOString())}
      </p>
      {/* ux-lint-allow-disabled: the line above says why. */}
      <Button
        type="submit"
        variant="primary"
        size="s"
        className="self-end"
        disabled={future}
        aria-describedby={noteId}
        data-testid="graph-as-of-apply"
      >
        {t('看这个时刻', 'View this instant')}
      </Button>
    </form>
  );
}
