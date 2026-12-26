import type { ModelRow } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import {
  ModelHealthNote,
  ModelHealthTag,
  ModelOption,
  withModelHealthNote,
} from '../kit/model-health.js';
import { Field, Select } from '../ui/Field.js';

/** The 入口模型 select's "no model of its own" choice — `entryModel: null` on the wire (pi's own
 *  default), which a `<select>` cannot carry as a value. */
const PLATFORM_DEFAULT = '__default__';

export interface EntryModelSelectProps {
  readonly id: string;
  /** The models this workspace may take as its entry model: its own non-empty allowed list, or
   *  the whole catalog when it does not restrict. */
  readonly options: readonly string[];
  /** The catalog rows, for each option's provider health (console audit P0-2). */
  readonly models: readonly ModelRow[];
  readonly value: string | null;
  readonly onChange: (entryModel: string | null) => void;
  readonly disabled?: boolean;
  readonly testId?: string;
  /** `false` (the workspace drawer): no 平台默认 choice — `update_workspace` cannot clear the entry
   *  model (the entry WorkerDefinition keeps the one it was created with); a legacy workspace
   *  without one shows a disabled "not set" placeholder until a model is picked. Default `true`
   *  (新建工作区, where omitting the model is a real choice). */
  readonly allowPlatformDefault?: boolean;
}

/**
 * components/platform/WorkspaceModelControls: the two model controls 新建工作区 and the workspace
 * drawer both render (P-A2) — the entry model every member's entry agent takes until they pick
 * their own in 我的智能体, and the allow-list 我的智能体 narrows to. One definition so the two
 * surfaces cannot drift apart on labels, testids or the `null`/`[]` encodings.
 */
export function EntryModelSelect({
  id,
  options,
  models,
  value,
  onChange,
  disabled = false,
  testId,
  allowPlatformDefault = true,
}: EntryModelSelectProps) {
  const t = useT();
  return (
    <Field
      id={id}
      label={t('入口模型', 'Entry model')}
      hint={t(
        '成员在「我的智能体」里没有自己选模型时用它。',
        'Used until a member picks their own model in My Agent.',
      )}
    >
      <Select
        id={id}
        value={value ?? PLATFORM_DEFAULT}
        onChange={(event) =>
          onChange(event.target.value === PLATFORM_DEFAULT ? null : event.target.value)
        }
        disabled={disabled}
        aria-describedby={withModelHealthNote(
          `${id}-hint`,
          `${id}-health`,
          models.filter((model) => options.includes(model.id)),
          value,
        )}
        data-testid={testId}
      >
        {allowPlatformDefault ? (
          <option value={PLATFORM_DEFAULT}>{t('平台默认', 'Platform default')}</option>
        ) : (
          <option value={PLATFORM_DEFAULT} disabled>
            {t('未设置', 'Not set — pick a model')}
          </option>
        )}
        {options.map((id) => (
          <ModelOption
            key={id}
            model={models.find((model) => model.id === id) ?? { id, provider: '' }}
            selected={id === value}
          />
        ))}
      </Select>
      <ModelHealthNote
        models={models.filter((model) => options.includes(model.id))}
        selectedId={value}
        canFix
        testId={testId ? `${testId}-health` : undefined}
        id={`${id}-health`}
      />
    </Field>
  );
}

export interface AllowedModelsChecklistProps {
  readonly models: readonly ModelRow[];
  readonly selected: readonly string[];
  readonly onChange: (allowedModels: readonly string[]) => void;
  readonly disabled?: boolean;
  readonly testId?: string;
}

/** The 允许的模型 checklist. An empty selection is *every* catalog model (`allowedModels: []` on
 *  the wire), not "none" — said on the control rather than left to be discovered. */
export function AllowedModelsChecklist({
  models,
  selected,
  onChange,
  disabled = false,
  testId,
}: AllowedModelsChecklistProps) {
  const t = useT();
  function toggle(id: string): void {
    onChange(selected.includes(id) ? selected.filter((m) => m !== id) : [...selected, id]);
  }

  return (
    <fieldset className="field">
      <legend className="field-label">
        {t('允许的模型', 'Allowed models')}
        <span className="field-hint" style={{ margin: 0 }}>
          {' '}
          {t('— 不勾 = 目录里全部', 'none ticked = every catalog model')}
        </span>
      </legend>
      <div className="stack-s model-checklist" data-testid={testId}>
        {models.length === 0 ? (
          <p className="field-hint">{t('目录里还没有模型。', 'No models in the catalog yet.')}</p>
        ) : (
          models.map((model) => (
            <div className="checkbox-with-note" key={model.id}>
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={selected.includes(model.id)}
                  onChange={() => toggle(model.id)}
                  disabled={disabled}
                />
                <span className="mono">{model.id}</span>
              </label>
              {/* Beside the label, not in it: the tag opens, and the checkbox's name is the id. */}
              <ModelHealthTag model={model} />
            </div>
          ))
        )}
      </div>
    </fieldset>
  );
}
