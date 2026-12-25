import {
  type FormEvent,
  type InputHTMLAttributes,
  type ReactNode,
  type Ref,
  type SelectHTMLAttributes,
  useId,
  useRef,
} from 'react';
import { useT } from '../../lib/i18n.js';
import { Button } from './button.js';
import { Icon } from './icon.js';

export interface FilterBarProps {
  /** The controls, in reading order: `FilterSearch`, `FilterSelect`, `FilterCheckbox`, or any other
   *  control. Each wraps to the next line whole, never away from its own label. */
  readonly children: ReactNode;
  /** Puts every filter back to the page's default. Pass it only while a filter differs from that
   *  default: the bar shows 「重置」 exactly then. */
  readonly onReset?: () => void;
  /** For a bar with an 「应用」 of its own; the others apply as they change. */
  readonly onSubmit?: () => void;
  /** How many rows the filters leave, at the bar's right end. */
  readonly count?: ReactNode;
  readonly testId?: string;
  readonly resetTestId?: string;
}

/**
 * components/kit/filter-bar (console redesign batch 8a, docs/console/design-gap-2026-12-23.md 9.6):
 * the one row of filters above a list or table, as the round-4 design draws it: a search box with
 * its icon, selects that read 「状态：全部」, checkboxes, and 「重置」 at the end. It replaces the
 * label-above-field forms each page built for itself, whose controls stood at different heights.
 */
export function FilterBar({
  children,
  onReset,
  onSubmit,
  count,
  testId,
  resetTestId,
}: FilterBarProps) {
  const t = useT();
  const form = useRef<HTMLFormElement>(null);
  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    onSubmit?.();
  }
  return (
    <form ref={form} className="filter-bar" onSubmit={handleSubmit} data-testid={testId}>
      {children}
      {onReset ? (
        <Button
          variant="ghost"
          onClick={() => {
            onReset();
            // The button goes away with the filters it cleared: focus moves to the bar's first
            // control instead of falling to <body>.
            form.current?.querySelector<HTMLElement>('input, select')?.focus();
          }}
          data-testid={resetTestId}
        >
          {t('重置', 'Reset')}
        </Button>
      ) : null}
      {count !== undefined ? (
        <span className="filter-bar-count" aria-live="polite">
          {count}
        </span>
      ) : null}
    </form>
  );
}

export interface FilterSearchProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'className' | 'onChange' | 'value'> {
  /** The accessible name; what is searched is said by `placeholder`. */
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}

/** The search box: the icon inside it, its label for assistive technology only. */
export function FilterSearch({ label, value, onChange, id, ...rest }: FilterSearchProps) {
  const generated = useId();
  const inputId = id ?? generated;
  return (
    <label className="filter-search" htmlFor={inputId}>
      <Icon name="search" size="s" className="filter-search-icon" />
      <span className="visually-hidden">{label}</span>
      <input
        id={inputId}
        type="search"
        className="input filter-search-input"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        {...rest}
      />
    </label>
  );
}

export interface FilterSelectProps
  extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'className' | 'onChange' | 'value'> {
  /** What it filters on, shown inside the control before the value: 「状态：全部」. */
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}

/** A native select whose label sits inside its outline, so the row needs no labels above it. */
export function FilterSelect({ label, value, onChange, id, children, ...rest }: FilterSelectProps) {
  const generated = useId();
  const selectId = id ?? generated;
  return (
    <span className="filter-select">
      <label className="filter-label" htmlFor={selectId}>
        {label}
      </label>
      <select
        id={selectId}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        {...rest}
      >
        {children}
      </select>
      <Icon name="chevron-down" size="s" className="filter-select-icon" />
    </span>
  );
}

export interface FilterFieldProps {
  readonly label: string;
  /** The control's own id. */
  readonly id: string;
  readonly children: ReactNode;
}

/** Any other control (an input with suggestions, a `kit/combobox`) in the same outline, its label
 *  inside before it. */
export function FilterField({ label, id, children }: FilterFieldProps) {
  return (
    <span className="filter-field">
      <label className="filter-label" htmlFor={id}>
        {label}
      </label>
      {children}
    </span>
  );
}

export interface FilterCheckboxProps {
  readonly label: ReactNode;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly inputRef?: Ref<HTMLInputElement>;
  readonly 'data-testid'?: string;
}

export function FilterCheckbox({
  label,
  checked,
  onChange,
  inputRef,
  ...rest
}: FilterCheckboxProps) {
  return (
    <label className="checkbox filter-checkbox">
      <input
        ref={inputRef}
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        {...rest}
      />
      <span>{label}</span>
    </label>
  );
}
