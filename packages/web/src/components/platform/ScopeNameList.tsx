import type { GateInstanceWire } from '@nexttime/shared';
import { type ReactNode, type RefObject, useRef, useState } from 'react';
import type { CapabilityCaller } from '../../lib/clients.js';
import { useT } from '../../lib/i18n.js';
import { Button } from '../kit/button.js';
import { PlatformError } from './PlatformError.js';

/**
 * platform/ScopeNameList: one of the lists of names an administrator keeps on a gate instance
 * (`update_gate_instance`) — the projects it may change (`GateChangeScope`, legacy 1153) and the
 * platform services whose log it may read (`GateLogScope`, legacy 1164). The gate reports what there
 * is to choose from, so names are picked, not typed; a listed name the gate does not report now
 * stays in the list, said as such. Saving replaces the whole list.
 */
export function ScopeNameList({
  http,
  gateId,
  param,
  testId,
  available,
  allowed: stored,
  excluded = null,
  removeOnly = false,
  absentNote,
  legend,
  intro,
  emptyNote,
  fixedRow,
  changeLine,
  nowLine,
  saveLabel,
  errorTitle,
  onChanged,
  fieldsetRef,
}: {
  readonly http: CapabilityCaller;
  readonly gateId: string;
  /** Which of the two lists a save writes. */
  readonly param: 'changeScopeAllowed' | 'logScopeAllowed';
  readonly testId: string;
  /** What the gate reports now. */
  readonly available: readonly string[];
  /** The list as it stands; `null`: nobody has set it. */
  readonly allowed: readonly string[] | null;
  /** A name that never takes a tick, and is not saved when an old list holds it. */
  readonly excluded?: string | null;
  /** Names can be taken off and none put on. */
  readonly removeOnly?: boolean;
  /** Beside a listed name the gate does not report. */
  readonly absentNote: string;
  readonly legend: string;
  readonly intro: ReactNode;
  /** Said when there is no name to show. */
  readonly emptyNote?: string;
  readonly fixedRow?: ReactNode;
  /** One line naming what a save would add and take off. */
  readonly changeLine: (added: readonly string[], removed: readonly string[]) => string;
  /** One line saying what the list means as it stands. */
  readonly nowLine: string;
  readonly saveLabel: string;
  readonly errorTitle: string;
  readonly onChanged: (instance: GateInstanceWire) => void;
  readonly fieldsetRef?: RefObject<HTMLFieldSetElement>;
}) {
  const t = useT();
  const allowed = stored ?? [];
  // Only what was ticked or unticked here, over the list as it now stands: the page refetches the
  // instance under an open drawer, and a list copied once would save the older one back.
  const [picked, setPicked] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const ownRef = useRef<HTMLFieldSetElement>(null);
  const boxRef = fieldsetRef ?? ownRef;

  const options = [...new Set([...available, ...allowed, ...picked.keys()])]
    .filter((name) => name !== excluded)
    .sort();
  const ticked = (name: string): boolean => picked.get(name) ?? allowed.includes(name);
  const chosen = options.filter(ticked);
  const added = chosen.filter((name) => !allowed.includes(name));
  const removed = allowed.filter((name) => !chosen.includes(name));
  const changed = added.length + removed.length > 0;
  // A list nobody has set can be saved empty: "none" is then a decision, and no longer warned of.
  const dirty = stored === null || changed;

  async function save(): Promise<void> {
    if (!dirty || saving) return;
    // The save button is off while it saves and after it: the focus would fall to the page.
    boxRef.current?.focus({ preventScroll: true });
    setSaving(true);
    setError(null);
    try {
      onChanged(
        await http.call<GateInstanceWire>('update_gate_instance', { gateId, [param]: chosen }),
      );
      setPicked(new Map());
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="stack-s" data-testid={testId}>
      <fieldset className="stack-s fieldset-box" ref={boxRef} tabIndex={-1}>
        <legend className="field-label">{legend}</legend>
        {intro}
        {options.length === 0 && emptyNote !== undefined ? (
          <p className="text-3 text-small" data-testid={`${testId}-empty`}>
            {emptyNote}
          </p>
        ) : null}
        {options.map((name) => (
          <label className="checkbox" key={name}>
            <input
              type="checkbox"
              checked={ticked(name)}
              onChange={(event) => {
                const { checked } = event.currentTarget;
                setPicked((now) => new Map(now).set(name, checked));
              }}
              disabled={saving || (removeOnly && !allowed.includes(name))}
            />
            <span className="row-wrap">
              <span className="mono wrap-anywhere">{name}</span>
              {available.includes(name) ? null : (
                <span className="text-3 text-small">{absentNote}</span>
              )}
            </span>
          </label>
        ))}
        {fixedRow}
      </fieldset>
      <PlatformError error={error} title={errorTitle} testId={`${testId}-error`} />
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <output className="text-small text-2 wrap-anywhere" data-testid={`${testId}-state`}>
          {changed ? changeLine(added, removed) : nowLine}
        </output>
        {/* ux-lint-allow-disabled: the line beside it says what is set now, and nothing differs. */}
        <Button
          variant="secondary"
          onClick={() => void save()}
          disabled={!dirty || saving}
          aria-busy={saving || undefined}
          data-testid={`${testId}-save`}
        >
          {saving ? t('正在保存…', 'Saving…') : saveLabel}
        </Button>
      </div>
    </div>
  );
}
