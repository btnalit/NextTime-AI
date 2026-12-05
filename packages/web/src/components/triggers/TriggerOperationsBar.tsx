import type { TriggerRunWire, TriggerWire } from '@nexttime/shared';
import { type ReactNode, useCallback, useState } from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import {
  type TriggerViewer,
  triggerErrors,
  triggerOperations,
  triggerRunNote,
} from '../../lib/triggers.js';
import { Button } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';

/** What the page says after an operation: what it did, or that the Trigger had moved on (409) and
 *  was read again. */
export type TriggerOperationOutcome =
  | { readonly kind: 'done'; readonly message: string }
  | { readonly kind: 'stale' };

export interface TriggerOperationsBarProps {
  readonly trigger: TriggerWire;
  readonly viewer: TriggerViewer;
  readonly http: CapabilityCaller;
  readonly onDone: (outcome: TriggerOperationOutcome) => void;
}

type OpenOp = 'runNow' | 'pause' | 'hold' | 'resume' | 'release' | 'delete' | null;

/** What a manual run did, in a sentence. */
export function runNowMessage(
  run: TriggerRunWire,
  t: Translate,
  actionKind?: TriggerWire['action']['kind'],
): string {
  if (run.outcome === 'started') {
    return t(
      '已立即运行：目标已经建好，结果会写回它的对话',
      'Run now: its goal was started and reports back to its conversation',
    );
  }
  const note = triggerRunNote(run, t, actionKind) ?? '';
  return run.outcome === 'skipped'
    ? t(`这次没有运行：${note}`, `This run did not start: ${note}`)
    : t(`这次没能发起：${note}`, `This run could not start: ${note}`);
}

/**
 * components/triggers/TriggerOperationsBar (S11 TR2b, C-006): the buttons for what the reader may do
 * to this scheduled task now (`lib/triggers.ts` `triggerOperations`), each behind a confirm sized to
 * what it does: 立即运行, 暂停 (for a workspace owner on someone else's, a hold), 锁定, 恢复,
 * 解除锁定, 修改 (the form) and 删除 (irreversible: it never runs again). Each re-reads the
 * Trigger afterwards; a refusal because it had moved on (409 `illegal_transition`) re-reads it too.
 */
export function TriggerOperationsBar({ trigger, viewer, http, onDone }: TriggerOperationsBarProps) {
  const t = useT();
  const can = useRoleCan(http);
  const canOpen = useCanOpen();
  const ops = triggerOperations(trigger, viewer, t);
  const [open, setOpen] = useState<OpenOp>(null);
  const errors = triggerErrors(t);
  const triggerId = trigger.id;

  const run = useCallback(
    async <R,>(call: Promise<R>, done: (result: R) => string): Promise<void> => {
      let result: R;
      try {
        result = await call;
      } catch (error) {
        if (error instanceof HttpError && error.code === 'illegal_transition') {
          onDone({ kind: 'stale' });
        }
        throw error;
      }
      onDone({ kind: 'done', message: done(result) });
    },
    [onDone],
  );

  const buttons: ReactNode[] = [];
  const waits: { op: string; reason: string }[] = [];
  const confirmFor = (
    op: Exclude<OpenOp, null>,
    label: string,
    variant: 'primary' | 'secondary' | 'danger',
    disabledReason: string | null,
    body: (anchor: ReactNode) => ReactNode,
  ) => {
    const anchor = (
      <Button
        variant={variant}
        size="s"
        disabled={disabledReason !== null}
        aria-describedby={disabledReason !== null ? `trigger-op-${op}-wait` : undefined}
        onClick={() => setOpen(op)}
        data-testid={`trigger-op-${op}`}
      >
        {label}
      </Button>
    );
    buttons.push(<span key={op}>{body(anchor)}</span>);
    if (disabledReason !== null) waits.push({ op, reason: `${label}：${disabledReason}` });
  };
  const openProps = (op: Exclude<OpenOp, null>) => ({
    open: open === op,
    onOpenChange: (next: boolean) => setOpen(next ? op : null),
    errorOverrides: errors,
    testId: `trigger-op-${op}-confirm`,
  });

  if (ops.runNow && can('run_trigger_now') !== false) {
    confirmFor(
      'runNow',
      t('立即运行', 'Run now'),
      'secondary',
      ops.runNow.disabledReason,
      (anchor) => (
        <Confirm
          tier="medium"
          {...openProps('runNow')}
          anchor={anchor}
          title={t('立即运行一次', 'Run it once now')}
          impact={[
            t(
              '按它现在的版本马上建一个目标，以你的名义、在它的预算内运行，结果写回它的对话',
              'Starts a goal from its current revision now, in your name and within its budget; it reports back to its conversation',
            ),
            t(
              '不改变它的状态和下次运行时间',
              'Changes neither its status nor its next scheduled time',
            ),
            t(
              '和到点时一样先检查：上一次的目标还没结束、工作区日成本上限没设或已用完时，这次记为「已跳过」',
              'Checked as a scheduled run is: if its last goal has not ended or the workspace’s daily cost cap is unset or spent, the run is recorded as skipped',
            ),
          ]}
          confirmLabel={t('立即运行', 'Run now')}
          onConfirm={() =>
            run(http.call<TriggerRunWire>('run_trigger_now', { triggerId }), (result) =>
              runNowMessage(result, t, trigger.action.kind),
            )
          }
        />
      ),
    );
  }

  if (ops.pause && can('pause_trigger') !== false) {
    const holds = ops.pause.holds;
    confirmFor(
      'pause',
      holds ? t('暂停并锁定', 'Pause and hold') : t('暂停', 'Pause'),
      'secondary',
      null,
      (anchor) => (
        <Confirm
          tier="medium"
          {...openProps('pause')}
          anchor={anchor}
          title={
            holds
              ? t('暂停并锁定这个定时任务', 'Pause and hold this scheduled task')
              : t('暂停这个定时任务', 'Pause this scheduled task')
          }
          impact={[
            t(
              '到点不再运行，每次错过的时间记为「已跳过」；已经发起的目标照常进行',
              'It no longer runs at its times — each is recorded as skipped; a goal already started goes on',
            ),
            ...(holds
              ? [
                  t(
                    '这是别人的定时任务，你的暂停是锁定：创建人不能自己恢复或立即运行，要等工作区所有者解除',
                    'This is someone else’s scheduled task, so your pause is a hold: its creator can neither resume nor run it until a workspace owner lifts the hold',
                  ),
                ]
              : []),
          ]}
          confirmLabel={holds ? t('暂停并锁定', 'Pause and hold') : t('暂停', 'Pause')}
          onConfirm={() =>
            run(http.call<TriggerWire>('pause_trigger', { triggerId }), () =>
              holds
                ? t('定时任务已暂停并锁定', 'Scheduled task paused and held')
                : t('定时任务已暂停', 'Scheduled task paused'),
            )
          }
        />
      ),
    );
  }

  if (ops.hold && can('pause_trigger') !== false) {
    confirmFor('hold', t('锁定', 'Hold'), 'secondary', null, (anchor) => (
      <Confirm
        tier="medium"
        {...openProps('hold')}
        anchor={anchor}
        title={t('锁定这个定时任务', 'Hold this scheduled task')}
        impact={[
          t(
            '它已经暂停；锁定后创建人不能自己恢复或立即运行，要等工作区所有者解除',
            'It is already paused; once held, its creator can neither resume nor run it until a workspace owner lifts the hold',
          ),
          t('创建人仍可修改或删除它', 'Its creator can still change or delete it'),
        ]}
        confirmLabel={t('锁定', 'Hold')}
        onConfirm={() =>
          run(http.call<TriggerWire>('pause_trigger', { triggerId }), () =>
            t('定时任务已锁定', 'Scheduled task held'),
          )
        }
      />
    ));
  }

  if (ops.resume && can('resume_trigger') !== false) {
    confirmFor('resume', t('恢复', 'Resume'), 'primary', ops.resume.disabledReason, (anchor) => (
      <Confirm
        tier="medium"
        {...openProps('resume')}
        anchor={anchor}
        title={t('恢复这个定时任务', 'Resume this scheduled task')}
        impact={[
          t(
            '从下一个时间点起照常运行；暂停期间错过的时间不会补跑',
            'It runs again from its next scheduled time; the times it missed while paused do not run',
          ),
          t(
            '恢复前会像新建时一样再检查：你的角色、流程版本仍在发布、工作区日成本上限、你生效中的定时任务数',
            'Checked as if it were made now: your role, the Procedure version still published, the workspace’s daily cost cap, your active scheduled tasks',
          ),
        ]}
        confirmLabel={t('恢复', 'Resume')}
        onConfirm={() =>
          run(http.call<TriggerWire>('resume_trigger', { triggerId }), () =>
            t('定时任务已恢复', 'Scheduled task resumed'),
          )
        }
      />
    ));
  }

  if (ops.release && can('release_trigger_hold') !== false) {
    confirmFor('release', t('解除锁定', 'Lift hold'), 'secondary', null, (anchor) => (
      <Confirm
        tier="medium"
        {...openProps('release')}
        anchor={anchor}
        title={t('解除锁定', 'Lift the hold')}
        impact={[
          t(
            '它仍然暂停：由创建人决定恢复、修改或删除，解除本身不会让它运行',
            'It stays paused: its creator decides to resume, change or delete it; lifting the hold runs nothing',
          ),
        ]}
        confirmLabel={t('解除锁定', 'Lift hold')}
        onConfirm={() =>
          run(http.call<TriggerWire>('release_trigger_hold', { triggerId }), () =>
            t('锁定已解除', 'Hold lifted'),
          )
        }
      />
    ));
  }

  if (
    ops.edit &&
    can('update_trigger') !== false &&
    canOpen(hrefs.editTrigger(triggerId)) !== false
  ) {
    buttons.push(
      <Button key="edit" variant="secondary" size="s" asChild>
        <a href={hrefs.editTrigger(triggerId)} data-testid="trigger-op-edit">
          {t('修改…', 'Change…')}
        </a>
      </Button>,
    );
  }

  if (ops.delete && can('delete_trigger') !== false) {
    confirmFor('delete', t('删除', 'Delete'), 'danger', null, (anchor) => (
      <Confirm
        tier="irreversible"
        {...openProps('delete')}
        anchor={anchor}
        title={t('删除这个定时任务', 'Delete this scheduled task')}
        target={trigger.name}
        impact={[
          t(
            '它再也不会运行，只在「已删除」里还能看到',
            'It never runs again and is listed only under Deleted',
          ),
          t(
            '它已经发起的目标、它的对话和审计记录都保留；还在进行的目标会继续，要停下请到目标页取消',
            'What it did stays: the goals it started, its conversation and the audit log; a goal still running goes on — cancel it on its page to stop it',
          ),
          ...(trigger.pendingRevision !== null
            ? [
                t(
                  `入口智能体提议、还在等确认的第 ${trigger.pendingRevision} 版随之作废`,
                  `The entry agent’s proposed revision ${trigger.pendingRevision}, still waiting to be confirmed, lapses with it`,
                ),
              ]
            : []),
        ]}
        confirmLabel={t('删除', 'Delete')}
        danger
        onConfirm={() =>
          run(http.call<TriggerWire>('delete_trigger', { triggerId }), () =>
            t('定时任务已删除', 'Scheduled task deleted'),
          )
        }
      />
    ));
  }

  if (buttons.length === 0) return null;
  return (
    <div className="stack-s" data-testid="trigger-operations">
      <div className="row-wrap">{buttons}</div>
      {waits.map((wait) => (
        <p
          key={wait.op}
          id={`trigger-op-${wait.op}-wait`}
          className="text-small text-3"
          data-testid="trigger-op-wait"
        >
          {wait.reason}
        </p>
      ))}
    </div>
  );
}
