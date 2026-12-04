import type { ReactNode } from 'react';
import { FieldDescriptionContext } from './field-description.js';
import { InfoTip } from './info-tip.js';

export interface FieldProps {
  /** The control's `id`; the label points at it and hint/error ids derive from it. */
  readonly id: string;
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly error?: string | null;
  readonly required?: boolean;
  /** A short explanation behind a "!" next to the label (`kit/info-tip`), for a setting whose
   *  effect is not obvious from its name. Never the only place something essential is said: that
   *  goes in `hint`, which is always visible. */
  readonly info?: string;
  /** What the "!" is about, when `label` is not plain text. Defaults to `label` itself. */
  readonly infoTopic?: string;
  readonly children: ReactNode;
}

/** `aria-describedby` value for a control inside `<Field id>` — hint and error ids, when shown.
 *  Same contract as `components/ui/Field`'s own `describedBy` (S8 W3 F1). */
export function describedBy(id: string, hasHint: boolean, hasError: boolean): string | undefined {
  const ids = [hasHint ? `${id}-hint` : null, hasError ? `${id}-error` : null].filter(Boolean);
  return ids.length > 0 ? ids.join(' ') : undefined;
}

/**
 * components/kit/field (S8 W3 F1, docs/development-tasks.md §5e F3 / S8 risk ①): the kit
 * replacement for `components/ui/Field` — label + control + hint + error, over the same `field` /
 * `field-label` / `field-required` / `field-hint` / `field-error` CSS classes so a page swapping
 * from the legacy component or a local replica renders pixel-identical. The control is passed as a
 * child and given `id` (and `aria-invalid`/`aria-describedby`, via `describedBy` above) by the
 * caller — keeps the primitive dumb and the form code explicit about which control it is
 * validating.
 */
export function Field({
  id,
  label,
  hint,
  error,
  required = false,
  info,
  infoTopic,
  children,
}: FieldProps) {
  const labelElement = (
    <label className="field-label" htmlFor={id}>
      {label}
      {required ? (
        <span className="field-required" aria-hidden>
          *
        </span>
      ) : null}
    </label>
  );
  return (
    <div className="field">
      {info !== undefined ? (
        // The "!" sits next to the label, not inside it: a button inside a <label> would also
        // activate the control it labels.
        <div className="field-label-row">
          {labelElement}
          <InfoTip
            topic={infoTopic ?? (typeof label === 'string' ? label : '')}
            className="field-info"
          >
            {info}
          </InfoTip>
        </div>
      ) : (
        labelElement
      )}
      <FieldDescriptionContext.Provider
        value={{ controlId: id, describedBy: describedBy(id, hint !== undefined, !!error) }}
      >
        {children}
      </FieldDescriptionContext.Provider>
      {hint !== undefined ? (
        <p className="field-hint" id={`${id}-hint`}>
          {hint}
        </p>
      ) : null}
      {error ? (
        <p className="field-error" id={`${id}-error`} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
