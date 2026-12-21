import type { GateChangeScopeWire, GateInstanceWire } from '@nexttime/shared';
import { type RefObject, useState } from 'react';
import type { CapabilityCaller } from '../../lib/clients.js';
import { sentenceGap, useT } from '../../lib/i18n.js';
import { Button } from '../kit/button.js';
import { Notice } from '../kit/notice.js';
import { PlatformError } from './PlatformError.js';

type Translate = ReturnType<typeof useT>;

/** Legacy 1153: this gate refuses every change it is asked for until an administrator says which
 *  targets it may change — nobody has yet, or (`platform` unknown) the gate cannot tell which
 *  project is the platform's own and so changes nothing whatever the list says. `null` for a gate
 *  that takes changes, one that announces no change scope, and one no workspace can ask: not
 *  enabled yet, or disabled with none left on it. */
export function changesBlocked(instance: GateInstanceWire): 'unset' | 'platform_unknown' | null {
  const scope = instance.changeScope;
  if (!scope || instance.status === 'discovered') return null;
  if (instance.status === 'disabled' && instance.enabledWorkspaceCount === 0) return null;
  if (scope.platform === null) return 'platform_unknown';
  return scope.allowed === null ? 'unset' : null;
}

/** The list badge for such an instance. */
export function changesBlockedBadge(instance: GateInstanceWire, t: Translate): string {
  return changesBlocked(instance) === 'platform_unknown'
    ? t('认不出平台项目 · 改动被拒', 'Platform project unknown · changes refused')
    : t('没设可改动的项目 · 改动被拒', 'No projects set · changes refused');
}

/** The platform overview's 需要人处理 line for such an instance. */
export function changesBlockedTitle(instance: GateInstanceWire, t: Translate): string {
  return changesBlocked(instance) === 'platform_unknown'
    ? t(
        `门「${instance.displayName}」认不出平台自己的 compose 项目，正拒绝一切改动`,
        `Gate "${instance.displayName}" cannot tell the platform's own compose project and is refusing every change`,
      )
    : t(
        `门「${instance.displayName}」还没设可以改动哪些 compose 项目，正拒绝一切改动`,
        `Gate "${instance.displayName}" has no compose projects set that it may change and is refusing every change`,
      );
}

/** At the top of the drawer: why this gate changes nothing, and the way to where that is set. */
export function ChangesBlockedNotice({
  instance,
  onGoToSetting,
}: {
  readonly instance: GateInstanceWire;
  readonly onGoToSetting: () => void;
}) {
  const t = useT();
  const blocked = changesBlocked(instance);
  if (blocked === null) return null;
  return (
    <Notice tone="warn" testId="gate-instance-changes-blocked">
      <div className="stack-s">
        <strong>{t('这个门现在拒绝一切改动', 'This gate is refusing every change')}</strong>
        <span>
          {blocked === 'unset'
            ? t(
                '还没人设过它可以改动哪些 compose 项目，所以重启容器、启动或停止项目的请求都会被拒，批准了也一样。读取不受影响。',
                'Nobody has set which compose projects it may change, so every request to restart a container or to start or stop a project is refused, approved or not. Reading is not affected.',
              )
            : t(
                '它查不到自己的容器属于哪个 compose 项目，分不清哪些容器是平台自己的，所以什么都不改。请检查门容器是不是用平台的 docker-compose.yml 启动的、有没有改过 hostname，修好后约一分钟自动恢复。读取不受影响。',
                "It cannot find which compose project its own container belongs to, so it cannot tell the platform's containers apart and changes nothing. Check that the gate container is started from the platform's docker-compose.yml and has no custom hostname; it recovers within about a minute once fixed. Reading is not affected.",
              )}
        </span>
        {blocked === 'unset' ? (
          <span>
            <Button
              variant="secondary"
              size="s"
              onClick={onGoToSetting}
              data-testid="gate-instance-go-to-change-scope"
            >
              {t('去设置可以改动的项目', 'Set the projects it may change')}
            </Button>
          </span>
        ) : null}
      </div>
    </Notice>
  );
}

/** One line naming what a save would grant and take away. */
function pendingChange(
  allowed: readonly string[],
  selected: readonly string[],
  t: Translate,
): string | null {
  const added = selected.filter((name) => !allowed.includes(name));
  const removed = allowed.filter((name) => !selected.includes(name));
  const parts = [
    added.length > 0
      ? t(`将允许：${added.join('、')}。`, `Will be allowed: ${added.join(', ')}.`)
      : null,
    removed.length > 0
      ? t(`将不再允许：${removed.join('、')}。`, `No longer allowed: ${removed.join(', ')}.`)
      : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(sentenceGap(t)) : null;
}

/**
 * platform/GateChangeScope (legacy 1153): which compose projects a gate instance may change
 * (`update_gate_instance` `changeScopeAllowed`). The Docker gate reaches every container of its
 * host; what it may restart, start or stop is only what is ticked here, and never the platform's
 * own project. The gate reports the projects it sees with each heartbeat, so they are picked, not
 * typed; a listed project that is not on the host now stays in the list, said as such.
 */
export function GateChangeScope({
  http,
  gateId,
  scope,
  onChanged,
  fieldsetRef,
}: {
  readonly http: CapabilityCaller;
  readonly gateId: string;
  readonly scope: GateChangeScopeWire;
  readonly onChanged: (instance: GateInstanceWire) => void;
  readonly fieldsetRef: RefObject<HTMLFieldSetElement>;
}) {
  const t = useT();
  const allowed = scope.allowed ?? [];
  // Only what was ticked or unticked here, over the list as it now stands: the page refetches the
  // instance under an open drawer, and a list copied once would save the older one back.
  const [picked, setPicked] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown | null>(null);

  // The platform's own project never takes a tick, so a list set while the gate could not tell it
  // (and which may hold it) is saved without it.
  const options = [...new Set([...scope.available, ...allowed, ...picked.keys()])]
    .filter((name) => name !== scope.platform)
    .sort();
  const ticked = (name: string): boolean => picked.get(name) ?? allowed.includes(name);
  const chosen = options.filter(ticked);
  const change = pendingChange(allowed, chosen, t);
  // A list nobody has set can be saved empty: "nothing" is then a decision, and no longer warned of.
  const dirty = scope.allowed === null || change !== null;

  async function save(): Promise<void> {
    if (!dirty || saving) return;
    setSaving(true);
    setError(null);
    try {
      onChanged(
        await http.call<GateInstanceWire>('update_gate_instance', {
          gateId,
          changeScopeAllowed: chosen,
        }),
      );
      setPicked(new Map());
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="stack-s" data-testid="gate-change-scope">
      <fieldset className="stack-s fieldset-box" ref={fieldsetRef} tabIndex={-1}>
        <legend className="field-label">
          {t('可以改动的 compose 项目', 'Compose projects it may change')}
        </legend>
        <p className="field-hint">
          {t(
            '只有勾选的项目，这个门才会重启其中的容器、启动或停止它。其余的一律拒绝，请求批准了也一样，不属于任何 compose 项目的容器也在内；每次改动仍要照常审批。',
            'The gate restarts containers of, starts and stops only the projects ticked here. Everything else is refused, approved or not, and so is a container in no compose project; each change still goes through approval as usual.',
          )}
        </p>
        {options.length === 0 ? (
          <p className="text-3 text-small" data-testid="gate-change-scope-empty">
            {t(
              '门在这台主机上没有看到别的 compose 项目。用 docker compose 启动一个以后，约一分钟内会出现在这里。',
              'The gate sees no other compose project on this host. One started with docker compose appears here within about a minute.',
            )}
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
              disabled={saving}
            />
            <span className="row-wrap">
              <span className="mono wrap-anywhere">{name}</span>
              {scope.available.includes(name) ? null : (
                <span className="text-3 text-small">
                  {t('主机上现在没有', 'not on the host now')}
                </span>
              )}
            </span>
          </label>
        ))}
        {scope.platform !== null ? (
          <label className="checkbox" data-testid="gate-change-scope-platform">
            <input type="checkbox" checked={false} disabled readOnly />
            <span className="row-wrap">
              <span className="mono wrap-anywhere">{scope.platform}</span>
              <span className="text-3 text-small">
                {t('平台自己，永远不能改动', "the platform's own, never changeable")}
              </span>
            </span>
          </label>
        ) : null}
      </fieldset>
      <PlatformError
        error={error}
        title={t('无法保存可以改动的项目', 'Could not save the projects it may change')}
        testId="gate-change-scope-error"
      />
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <span className="text-small text-2 wrap-anywhere" data-testid="gate-change-scope-state">
          {change ??
            (scope.allowed === null
              ? t(
                  '现在：没设过，一切改动都被拒。不勾选直接保存，就是定为一个都不许改。',
                  'Now: not set, every change is refused. Saving with nothing ticked settles it as none.',
                )
              : allowed.length === 0
                ? t('现在：一个都不许改。', 'Now: none may be changed.')
                : scope.platform === null
                  ? t(
                      `现在：名单上有 ${allowed.length} 个项目，但门一个都不改，原因见上方的说明。`,
                      `Now: ${allowed.length} project(s) on the list, but the gate changes none of them; the note above says why.`,
                    )
                  : t(
                      `现在：允许改动 ${allowed.length} 个项目。`,
                      `Now: ${allowed.length} project(s) may be changed.`,
                    ))}
        </span>
        {/* ux-lint-allow-disabled: the line beside it says what is set now, and nothing differs. */}
        <Button
          variant="secondary"
          onClick={() => void save()}
          disabled={!dirty || saving}
          aria-busy={saving || undefined}
          data-testid="gate-change-scope-save"
        >
          {saving ? t('正在保存…', 'Saving…') : t('保存可改动的项目', 'Save the projects')}
        </Button>
      </div>
    </div>
  );
}
