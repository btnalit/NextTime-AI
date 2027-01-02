import type { OperationParamSummaryWire, OperationSummaryWire } from '@nexttime/shared';
import { type ReactNode, useState } from 'react';
import type { CapabilityCaller } from '../../lib/clients.js';
import { actionKindTagText, shortId } from '../../lib/format.js';
import {
  type OperationChoice,
  confirmsAbsence,
  useGateOperations,
} from '../../lib/gate-operations.js';
import type { GatekeeperListRow } from '../../lib/governance.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { transportKindLabel } from '../../lib/labels.js';
import { hrefs } from '../../lib/router.js';
import { sameNameIds, withSameNameId } from '../../lib/same-name.js';
import { BLAST_RADIUS_TONES } from '../../lib/status-tone.js';
import { Button } from '../kit/button.js';
import { Combobox } from '../kit/combobox.js';
import { Field, describedBy } from '../kit/field.js';
import { Notice } from '../kit/notice.js';
import { RouteLink } from '../kit/route-link.js';
import { Select } from '../kit/select.js';

/** GO19b: what an operation step of a plan may call (`application/goal/plan.ts` `pinnedOperation`). */
const acts = (row: OperationSummaryWire): boolean => row.mode === 'execute';

/** The note beside an Operation in the picker: its declared blast radius — or, where that matters
 *  (`marksLooks`), that it only looks. */
function operationSecondary(
  choice: OperationChoice,
  marksLooks: boolean,
  t: Translate,
): string | undefined {
  if (marksLooks && choice.looks) return t('只查看', 'Only looks');
  if (choice.blastRadius === null) return undefined;
  const label = BLAST_RADIUS_TONES[choice.blastRadius].label;
  return typeof label === 'string' ? label : t(label.zh, label.en);
}

/**
 * A gate + one of its Operations — an `operation` step's (console-ux-2), and since legacy 453 the
 * gate a `verify` step's check observes: the Operation is chosen from the picked
 * gate's published Operations (`lib/gate-operations.ts`) instead of typed, so a typo can no longer
 * save a step that fails at publish. "手动输入" stays as a fallback — and is what renders while the
 * gate directory is unavailable (typed gate id), the list fails to load or is empty, or a
 * prefilled name is not on the list (a copied step whose Operation has since changed).
 */
export function OperationStepFields({
  http,
  prefix,
  gatekeeperId,
  operationName,
  testPrefix = 'procedure-step',
  gateLabel,
  gatekeepers,
  busy,
  gateError,
  operationError,
  absence = false,
  inPlan = false,
  marksLooks = false,
  renderParams,
  onChange,
}: {
  readonly http: CapabilityCaller;
  readonly prefix: string;
  readonly gatekeeperId: string;
  readonly operationName: string;
  /** Where the test ids start (`procedure-step-operation`, …). */
  readonly testPrefix?: string;
  readonly gateLabel?: string;
  readonly gatekeepers?: readonly GatekeeperListRow[];
  readonly busy: boolean;
  readonly gateError: string | null;
  readonly operationError: string | null;
  /** S11 「门确认不存在」 B: an absence check's Operation — only the gate's Operations that declare
   *  which answers mean "does not exist", confirmed when published ({@link confirmsAbsence}), are
   *  offered. */
  readonly absence?: boolean;
  /** GO19b: an action of a goal's plan — only Operations that act are offered, and a plan naming
   *  another is refused when it is sent, not when a Procedure is published. */
  readonly inPlan?: boolean;
  /** GO19b: a step of a Procedure — an Operation that only looks may be chosen (the Procedure is
   *  then followed by hand) and is marked as one, since no goal is made from such a step. */
  readonly marksLooks?: boolean;
  /** Legacy 775: what goes under the Operation, given its params (legacy 465) — `undefined` when
   *  they are not known (no gate from the directory, an Operation not on its list, an older
   *  kernel) — and whether it is known to only look. */
  readonly renderParams?: (
    params: readonly OperationParamSummaryWire[] | undefined,
    looks: boolean,
  ) => ReactNode;
  readonly onChange: (patch: {
    readonly gatekeeperId?: string;
    readonly operationName?: string;
  }) => void;
}) {
  const t = useT();
  const [manualChosen, setManualChosen] = useState(false);
  const hasDirectory = gatekeepers !== undefined && gatekeepers.length > 0;
  const gateSame = sameNameIds(
    gatekeepers,
    (row) => row.id,
    (row) => row.name,
  );
  const gate = gatekeepers?.find((row) => row.id === gatekeeperId);
  // Only a gate from the directory is queried — a half-typed id would be a 400 per keystroke.
  const operations = useGateOperations(
    http,
    gate ? { gatekeeperId: gate.id } : null,
    absence ? confirmsAbsence : inPlan ? acts : undefined,
  );
  const choices: readonly OperationChoice[] =
    operations.state.status === 'ready' ? operations.state.choices : [];
  const name = operationName.trim();
  const listUnavailable =
    operations.state.status === 'error' ||
    (operations.state.status === 'ready' && choices.length === 0);
  const notOnList =
    operations.state.status === 'ready' &&
    name !== '' &&
    !choices.some((choice) => choice.name === name);
  const manual = !hasDirectory || manualChosen || listUnavailable || notOnList;
  const chosen = gate !== undefined ? choices.find((choice) => choice.name === name) : undefined;
  // #780 UX P3-3: an absence check on a gate that offers no Operation able to confirm "not there"
  // — any name typed would fail at publish, so nothing is typed; the note below says what to do.
  const noAbsenceChoice =
    absence && gate !== undefined && operations.state.status === 'ready' && choices.length === 0;
  // Legacy 498: the notes under the Operation field are about it — said to whoever focuses it
  // (a disabled field's note says why it is disabled and where to go instead).
  const listError = operations.state.status === 'error';
  const listEmpty =
    gate !== undefined && operations.state.status === 'ready' && choices.length === 0;
  const unknownShown = gate !== undefined && notOnList && (absence || choices.length > 0);
  const operationNotes = [
    describedBy(`${prefix}-operation`, manual && !noAbsenceChoice, !!operationError),
    listError ? `${prefix}-operations-error` : undefined,
    listEmpty ? `${prefix}-operations-empty` : undefined,
    unknownShown ? `${prefix}-unknown-operation` : undefined,
  ].filter((part): part is string => part !== undefined);
  const operationDescribedBy = operationNotes.length > 0 ? operationNotes.join(' ') : undefined;

  return (
    <div className="stack-s">
      <div className="row-wrap operation-step-row">
        <Field
          id={`${prefix}-gatekeeper`}
          label={gateLabel ?? t('门', 'Gate')}
          required
          error={gateError}
        >
          {hasDirectory ? (
            <Select
              id={`${prefix}-gatekeeper`}
              aria-label={gateLabel ?? t('门', 'Gate')}
              invalid={!!gateError}
              aria-describedby={describedBy(`${prefix}-gatekeeper`, false, !!gateError)}
              value={gatekeeperId}
              onChange={(event) =>
                // A name picked from the previous gate's list may not exist on the new one; a
                // typed name is the person's own and stays.
                onChange({
                  gatekeeperId: event.target.value,
                  ...(manual ? {} : { operationName: '' }),
                })
              }
              disabled={busy}
            >
              <option value="">{t('选择一个门…', 'Choose a gate…')}</option>
              {gatekeeperId !== '' && gate === undefined ? (
                <option value={gatekeeperId}>
                  {t(
                    `${shortId(gatekeeperId)}（不在列表里）`,
                    `${shortId(gatekeeperId)} (not listed)`,
                  )}
                </option>
              ) : null}
              {gatekeepers.map((row) => (
                <option key={row.id} value={row.id}>
                  {withSameNameId(row.name, row.id, gateSame)} · {transportKindLabel(row.kind, t)}
                </option>
              ))}
            </Select>
          ) : (
            <input
              className="input input-mono"
              id={`${prefix}-gatekeeper`}
              aria-invalid={!!gateError || undefined}
              aria-describedby={describedBy(`${prefix}-gatekeeper`, false, !!gateError)}
              value={gatekeeperId}
              onChange={(event) => onChange({ gatekeeperId: event.target.value })}
              onBlur={() => onChange({ gatekeeperId: gatekeeperId.trim() })}
              disabled={busy}
            />
          )}
        </Field>
        <Field
          id={`${prefix}-operation`}
          label={t('动作名', 'Action')}
          required
          error={operationError}
          hint={
            manual && !noAbsenceChoice
              ? t(
                  '手动输入：与门上已发布的动作名完全一致（区分大小写）。',
                  'Manual entry: the action name exactly as the gate publishes it (case-sensitive).',
                )
              : undefined
          }
        >
          {manual ? (
            <input
              className="input input-mono"
              id={`${prefix}-operation`}
              value={operationName}
              onChange={(event) => onChange({ operationName: event.target.value })}
              onBlur={() => onChange({ operationName: operationName.trim() })}
              disabled={busy || noAbsenceChoice}
              aria-invalid={!!operationError || notOnList || undefined}
              aria-describedby={operationDescribedBy}
              data-testid={`${testPrefix}-operation-input`}
            />
          ) : (
            // console-ux-3: a gate imported from OpenAPI can publish hundreds of Operations —
            // searchable instead of a native select.
            <Combobox
              id={`${prefix}-operation`}
              options={choices.map((choice) => ({
                value: choice.name,
                label: actionKindTagText(choice.name),
                secondary: operationSecondary(choice, marksLooks, t),
              }))}
              value={operationName}
              onChange={(operationName) => onChange({ operationName })}
              loading={operations.state.status === 'loading'}
              disabled={busy || operations.state.status === 'idle'}
              invalid={!!operationError}
              aria-describedby={operationDescribedBy}
              mono
              placeholder={
                operations.state.status === 'idle'
                  ? t('先选择门', 'Choose a gate first')
                  : operations.state.status === 'loading'
                    ? t('正在加载动作…', 'Loading actions…')
                    : t('输入以搜索动作…', 'Type to search actions…')
              }
              testId={`${testPrefix}-operation`}
            />
          )}
        </Field>
      </div>
      {listError ? (
        <Notice
          tone="warn"
          id={`${prefix}-operations-error`}
          testId={`${testPrefix}-operations-error`}
        >
          {t(
            '无法加载这个门的动作列表，已切换为手动输入。',
            'Could not load this gate’s actions — switched to manual entry.',
          )}{' '}
          <Button variant="ghost" size="s" onClick={operations.reload}>
            {t('重试', 'Retry')}
          </Button>
        </Notice>
      ) : null}
      {gate && listEmpty ? (
        absence ? (
          <span
            className="text-3 text-small"
            id={`${prefix}-operations-empty`}
            data-testid={`${testPrefix}-operations-empty`}
          >
            {t(
              `门「${gate.name}」上没有能确认“不存在”的动作：要用的动作得声明哪些回答表示要查的东西不存在，并在发布时有人确认过门用的凭证看得到要查的东西。`,
              `Gate “${gate.name}” has no action that can confirm something is not there: the action must declare which answers mean the thing looked up does not exist, and someone must have confirmed at publish that the gate’s credentials can see what it looks up.`,
            )}{' '}
            <RouteLink href={hrefs.catalog('operations')}>
              {t('到能力目录声明并确认', 'Declare and confirm it in the catalog')}
            </RouteLink>
          </span>
        ) : (
          <span
            className="text-3 text-small"
            id={`${prefix}-operations-empty`}
            data-testid={`${testPrefix}-operations-empty`}
          >
            {inPlan
              ? t(
                  `门「${gate.name}」没有已发布的、会改动系统的动作，换一道门。`,
                  `Gate “${gate.name}” publishes no action that changes anything — pick another gate.`,
                )
              : t(
                  `门「${gate.name}」还没有已发布的动作，请手动输入名称。`,
                  `Gate “${gate.name}” has no published action yet — type the name manually.`,
                )}
          </span>
        )
      ) : null}
      {gate && unknownShown ? (
        <Notice
          tone="warn"
          id={`${prefix}-unknown-operation`}
          testId={`${testPrefix}-unknown-operation`}
        >
          {absence
            ? t(
                `门「${gate.name}」上的「${actionKindTagText(name)}」没有发布、没有声明哪些回答表示不存在，或者发布时没人确认过；发布这个流程时会失败。`,
                `On gate “${gate.name}”, “${actionKindTagText(name)}” is not published, declares no answer that means "not there", or nobody confirmed it at publish; publishing this Procedure would fail.`,
              )
            : inPlan
              ? t(
                  `门「${gate.name}」上没有已发布的、会改动系统的动作「${actionKindTagText(name)}」，改成它会被拒绝。请从列表选择，或检查拼写。`,
                  `Gate “${gate.name}” publishes no action “${actionKindTagText(name)}” that changes anything; changing the step to it would be refused. Choose from the list or check the spelling.`,
                )
              : t(
                  `门「${gate.name}」上没有已发布的「${actionKindTagText(name)}」；发布这个流程时会失败。请从列表选择，或检查拼写。`,
                  `Gate “${gate.name}” publishes no “${actionKindTagText(name)}”; publishing this Procedure would fail. Choose from the list or check the spelling.`,
                )}
        </Notice>
      ) : null}
      {gate && choices.length > 0 ? (
        <div>
          <Button
            variant="ghost"
            size="s"
            disabled={busy}
            onClick={() => {
              if (manual) {
                setManualChosen(false);
                if (notOnList) onChange({ operationName: '' });
              } else {
                setManualChosen(true);
              }
            }}
            data-testid={`${testPrefix}-operation-mode`}
          >
            {manual ? t('从列表选择', 'Choose from the list') : t('手动输入', 'Type it manually')}
          </Button>
        </div>
      ) : null}
      {marksLooks && chosen?.looks === true ? (
        <Notice tone="warn" testId={`${testPrefix}-operation-looks`}>
          {t(
            `「${actionKindTagText(name)}」只查看，不改动系统，所以带着这一步的流程只能照着手工走，生成不了目标。要在目标里查看，用「验证」步骤的检查，或者交给 Worker 步骤。`,
            `“${actionKindTagText(name)}” only looks and changes nothing, so a Procedure with this step can only be followed by hand; no goal is made from it. To look at something in a goal, use the check of a Verify step, or leave it to a Worker step.`,
          )}
        </Notice>
      ) : null}
      {renderParams?.(chosen?.params, chosen?.looks === true)}
    </div>
  );
}
