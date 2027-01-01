import type { GateInstanceWire, GateLogScopeWire } from '@nexttime/shared';
import type { CapabilityCaller } from '../../lib/clients.js';
import { sentenceGap, useT } from '../../lib/i18n.js';
import { Notice } from '../kit/notice.js';
import { ScopeNameList } from './ScopeNameList.js';

type Translate = ReturnType<typeof useT>;

/** One line naming what a save would open and close. */
function pendingChange(added: readonly string[], removed: readonly string[], t: Translate): string {
  return [
    added.length > 0
      ? t(`日志将读得到：${added.join('、')}。`, `Logs that can be read: ${added.join(', ')}.`)
      : null,
    removed.length > 0
      ? t(
          `日志将读不到：${removed.join('、')}。`,
          `Logs that can no longer be read: ${removed.join(', ')}.`,
        )
      : null,
  ]
    .filter((part): part is string => part !== null)
    .join(sentenceGap(t));
}

/** What the list means as it stands. */
function readableNow(scope: GateLogScopeWire, t: Translate): string {
  if (scope.announced === null) {
    return t('现在：门不检查这份名单。', 'Now: the gate does not check this list.');
  }
  if (scope.allowed === null) {
    return t(
      '现在：没设过，一个都读不到。不勾选直接保存，就是定为一个都不给读。',
      'Now: not set, none can be read. Saving with nothing ticked settles it as none.',
    );
  }
  const count = scope.allowed.length;
  if (count === 0) return t('现在：一个都不给读。', 'Now: none can be read.');
  return scope.announced.available === null
    ? t(
        `现在：名单上有 ${count} 个服务，但门认不出平台自己的项目，什么日志都不给读。`,
        `Now: ${count} service(s) on the list, but the gate cannot tell the platform's own project and reads no log at all.`,
      )
    : t(`现在：${count} 个服务的日志读得到。`, `Now: the logs of ${count} service(s) can be read.`);
}

/**
 * platform/GateLogScope (legacy 1164): which of the platform's own services a gate instance may read
 * the log of (`update_gate_instance` `logScopeAllowed`), beside the projects it may change. The list
 * is one for the gate instance: a service ticked here is readable in every workspace that enabled
 * the gate, which is why the section says so before anything is ticked.
 *
 * `scope.announced` `null` is a gate that checks no list — one from before it — and then every
 * platform service's log can be read, whatever is set here. That is said instead of "none", and a
 * list set earlier can only be shortened.
 */
export function GateLogScope({
  http,
  gateId,
  scope,
  onChanged,
}: {
  readonly http: CapabilityCaller;
  readonly gateId: string;
  readonly scope: GateLogScopeWire | null;
  readonly onChanged: (instance: GateInstanceWire) => void;
}) {
  const t = useT();
  const legend = t('可以读日志的平台服务', 'Platform services whose log can be read');
  const unchecked = (
    <Notice tone="warn" testId="gate-log-scope-unchecked">
      {t(
        '这个门的版本还不按名单限制日志：启用了它的工作区，成员读得到平台每个服务的日志。门升级到和平台同一版本、重新上报后，才能在这里点名。',
        'This version of the gate does not limit logs by a list: members of every workspace that enabled it can read the log of every platform service. Services can be named here once the gate runs the same version as the platform and has announced itself again.',
      )}
    </Notice>
  );
  if (scope === null) {
    return (
      <fieldset className="stack-s fieldset-box" data-testid="gate-log-scope">
        <legend className="field-label">{legend}</legend>
        {unchecked}
      </fieldset>
    );
  }
  const { announced, allowed } = scope;
  return (
    <ScopeNameList
      http={http}
      gateId={gateId}
      param="logScopeAllowed"
      testId="gate-log-scope"
      available={announced?.available ?? []}
      allowed={allowed}
      removeOnly={announced === null}
      absentNote={
        announced === null
          ? t('这个门的版本还不检查它', 'this version of the gate does not check it')
          : t('门现在没有报告它', 'not reported by the gate now')
      }
      legend={legend}
      intro={
        <>
          {announced === null ? (
            unchecked
          ) : (
            <p className="field-hint">
              {t(
                '勾选的服务，启用了这个门的每个工作区的成员都读得到它的日志。没勾选的，清单和详情仍看得到，日志读不到。别的 compose 项目的日志不看这份名单。',
                'The log of a service ticked here can be read by the members of every workspace that enabled this gate. For one not ticked, the list and its details stay visible and its log cannot be read. Logs of other compose projects do not go by this list.',
              )}
            </p>
          )}
          {announced !== null && allowed === null ? (
            <Notice tone="info" testId="gate-log-scope-unset">
              {t('平台服务的日志现在都读不到。', "No platform service's log can be read now.")}
            </Notice>
          ) : null}
        </>
      }
      emptyNote={
        announced === null
          ? undefined
          : t(
              '门现在没有报告平台有哪些服务，暂时没有可勾选的。',
              'The gate reports no platform services now, so there is none to tick.',
            )
      }
      changeLine={(added, removed) => pendingChange(added, removed, t)}
      nowLine={readableNow(scope, t)}
      saveLabel={t('保存可读日志的服务', 'Save the services')}
      errorTitle={t(
        '无法保存可以读日志的平台服务',
        'Could not save the platform services whose log can be read',
      )}
      onChanged={onChanged}
    />
  );
}
