import { type ReactNode, useId } from 'react';
import { cn } from '../../lib/cn.js';
import { InfoTip } from './info-tip.js';

export interface SegmentedChoiceOption<V extends string> {
  readonly value: V;
  readonly label: string;
  /** Not on offer now; the `hint` says why. */
  readonly disabled?: boolean;
  readonly testId?: string;
}

export interface SegmentedChoiceProps<V extends string> {
  /** What is being chosen: the group's visible label and its accessible name. */
  readonly label: string;
  /** A sentence behind a "!" beside the label (`kit/info-tip`). */
  readonly info?: string;
  readonly value: V;
  readonly options: readonly SegmentedChoiceOption<V>[];
  readonly onChange: (value: V) => void;
  readonly disabled?: boolean;
  /** What the choice does, under it: always visible, and read with the group. */
  readonly hint?: ReactNode;
  readonly hintTestId?: string;
}

/**
 * components/kit/segmented-choice (console redesign batch 9b): a form's choice among two or three
 * short options, side by side in one outline — the round-4 design's 处理方式 and 请求人自批 in the
 * approval-rule drawer. It looks like `kit/tabs`'s segmented control and is not one: a tab shows
 * something else at once, this sets a value the form saves later, so it is a radio group (native
 * radios, so the arrow keys and form semantics come with them).
 */
export function SegmentedChoice<V extends string>({
  label,
  info,
  value,
  options,
  onChange,
  disabled = false,
  hint,
  hintTestId,
}: SegmentedChoiceProps<V>) {
  const id = useId();
  return (
    <div className="field">
      <div className="field-label-row">
        <span className="field-label" id={`${id}-label`}>
          {label}
        </span>
        {info !== undefined ? (
          <InfoTip topic={label} className="field-info">
            {info}
          </InfoTip>
        ) : null}
      </div>
      <div
        role="radiogroup"
        aria-labelledby={`${id}-label`}
        aria-describedby={hint !== undefined ? `${id}-hint` : undefined}
        className="inline-flex max-w-full flex-wrap self-start overflow-hidden rounded-m border border-control-border bg-surface-1"
      >
        {options.map((option) => {
          const off = disabled || option.disabled === true;
          const chosen = option.value === value;
          return (
            <label
              key={option.value}
              className={cn(
                // The ring sits inside, since the outline clips; `-ml-px` as in `kit/tabs`.
                '-ml-px relative inline-flex min-h-8 items-center whitespace-nowrap border-border-strong border-l px-3 text-13 transition-colors has-focus-visible:outline-2 has-focus-visible:-outline-offset-2 has-focus-visible:outline-accent',
                chosen ? 'bg-surface-4 font-medium text-text' : 'text-text-2',
                off ? 'cursor-not-allowed' : 'cursor-pointer',
                off && !chosen && 'text-text-3 opacity-60',
                !off && !chosen && 'hover:bg-surface-2 hover:text-text',
              )}
            >
              <input
                type="radio"
                className="visually-hidden"
                name={id}
                value={option.value}
                checked={chosen}
                onChange={() => onChange(option.value)}
                // A radio that is already on fires no `change`. The caller may be showing a value it
                // forces for now; pressing it says the person wants that one, so it is told.
                onClick={chosen ? () => onChange(option.value) : undefined}
                disabled={off}
                data-testid={option.testId}
              />
              {option.label}
            </label>
          );
        })}
      </div>
      {hint !== undefined ? (
        <p className="field-hint" id={`${id}-hint`} data-testid={hintTestId}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}
