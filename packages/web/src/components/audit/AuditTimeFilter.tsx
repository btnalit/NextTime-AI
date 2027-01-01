import { useEffect, useRef, useState } from 'react';
import {
  AUDIT_SPAN_VALUES,
  type AuditTime,
  auditSpanLabel,
  localInput,
  readAuditTime,
  startOfToday,
  typedInstant,
} from '../../lib/audit-time.js';
import { useT } from '../../lib/i18n.js';
import { FilterField, FilterSelect } from '../kit/filter-bar.js';

const STRETCH = 'stretch';
/** A time still being typed is not asked about: the list follows once it has stood this long, or
 *  when the field is left. */
const SETTLES_AFTER_MS = 800;

/**
 * components/audit/AuditTimeFilter (C-021): 「时间」 in an audit's filter bar — a recent span, or a
 * stretch with a start and an end. Held by the page that uses it (its address): this shows `value`
 * and reports a change whole, all three keys, so the page replaces what it had. `idPrefix` names
 * the controls of each audit apart.
 */
export function AuditTimeFilter({
  value,
  onChange,
  idPrefix = 'audit',
}: {
  readonly value: AuditTime;
  readonly onChange: (next: Readonly<Record<keyof AuditTime, string | undefined>>) => void;
  readonly idPrefix?: string;
}) {
  const t = useT();
  const { within, from, to } = readAuditTime(value);
  const isStretch = from !== undefined || to !== undefined;
  const none = { within: undefined, from: undefined, to: undefined };
  return (
    <>
      <FilterSelect
        id={`${idPrefix}-time`}
        label={t('时间', 'Time')}
        value={isStretch ? STRETCH : (within ?? '')}
        onChange={(next) =>
          onChange(
            next === STRETCH
              ? { ...none, from: startOfToday() }
              : { ...none, within: next === '' ? undefined : next },
          )
        }
        data-testid={`${idPrefix}-time`}
      >
        <option value="">{t('全部', 'Any')}</option>
        {AUDIT_SPAN_VALUES.map((span) => (
          <option key={span} value={span}>
            {auditSpanLabel(span, t)}
          </option>
        ))}
        <option value={STRETCH}>{t('指定时间…', 'From … to …')}</option>
      </FilterSelect>
      {isStretch ? (
        <>
          <TimeField
            id={`${idPrefix}-time-from`}
            label={t('从', 'From')}
            value={from}
            onChange={(next) => onChange({ ...none, from: next, to })}
          />
          <TimeField
            id={`${idPrefix}-time-to`}
            label={t('到', 'To')}
            value={to}
            onChange={(next) => onChange({ ...none, from, to: next })}
          />
        </>
      ) : null}
    </>
  );
}

function TimeField({
  id,
  label,
  value,
  onChange,
}: {
  readonly id: string;
  readonly label: string;
  readonly value: string | undefined;
  readonly onChange: (next: string | undefined) => void;
}) {
  const t = useT();
  const shown = localInput(value);
  const [typed, setTyped] = useState(shown);
  const [dropped, setDropped] = useState(false);
  // The address changed under the field (a saved filter, going back): it shows that.
  const last = useRef(shown);
  if (last.current !== shown) {
    last.current = shown;
    if (typed !== shown) setTyped(shown);
    if (dropped) setDropped(false);
  }
  const report = useRef(onChange);
  report.current = onChange;
  const settle = (text: string) => {
    const next = typedInstant(text);
    if (next === undefined || text === last.current) return;
    report.current(next ?? undefined);
  };
  const settleRef = useRef(settle);
  settleRef.current = settle;
  // Emptying a segment empties the whole value, and it may be on its way to another time: only
  // leaving the field takes the time away.
  useEffect(() => {
    if (typed === '') return;
    const timer = setTimeout(() => settleRef.current(typed), SETTLES_AFTER_MS);
    return () => clearTimeout(timer);
  }, [typed]);
  return (
    <>
      <FilterField id={id} label={label}>
        <input
          id={id}
          className="input"
          type="datetime-local"
          // Four digits of a year, and the next one typed goes on to the hour.
          max="9999-12-31T23:59"
          value={typed}
          onFocus={() => setDropped(false)}
          onChange={(event) => setTyped(event.target.value)}
          onBlur={(event) => {
            const input = event.target;
            // Left with half a time, which reads as an empty value, or a year nobody means: the
            // field shows what the list is asked again, and says so. Written to the input itself —
            // to React an empty value that stays empty is nothing to write.
            if (input.validity.badInput || typedInstant(input.value) === undefined) {
              input.value = shown;
              setTyped(shown);
              setDropped(true);
            } else settle(input.value);
          }}
          data-testid={id}
        />
      </FilterField>
      {dropped ? (
        <output className="audit-filter-error text-warn text-small" data-testid={`${id}-dropped`}>
          {shown === ''
            ? t(
                `「${label}」没有填全，已清空：日期和时分都要填。`,
                `“${label}” was incomplete and is cleared: it needs both a date and a time.`,
              )
            : t(
                `「${label}」没有填全，仍按原来的时间：日期和时分都要填。`,
                `“${label}” was incomplete, so its earlier time stays: it needs both a date and a time.`,
              )}
        </output>
      ) : null}
    </>
  );
}
