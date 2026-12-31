import type { GateHealthWire } from '@nexttime/shared';
import { visibleText } from '@nexttime/shared';
import { useState } from 'react';
import { type Translate, sentenceGap, useT } from '../../lib/i18n.js';
import { Button } from '../kit/button.js';
import { Icon } from '../kit/icon.js';
import { Notice } from '../kit/notice.js';

/**
 * components/connect/UnusableOperations (legacy 1185): what a reader sees about a gate that runs
 * and answers while its own configuration refuses some of the Operations it lists — health
 * `misconfigured`. An ssh gate with no command policy refuses every read, and used to read as
 * healthy. One wording for every place that says so: which Operations, and what puts it right.
 *
 * Only the gate's configuration on the host fixes it, never a grant or a new onboarding. `reader`:
 * `keeper` can go and change it (a platform administrator); `member` has to ask.
 */

/** More names than this are folded: whoever writes the missing rules needs every one. */
const NAMES_SHOWN = 8;

export interface UnusableOperationsNoticeProps {
  readonly health: GateHealthWire | undefined;
  /** Absent when the kernel named none this reader sees. */
  readonly operations: readonly string[] | undefined;
  /** How many Operations the reader sees of the gate, refused or not. */
  readonly operationCount: number;
  readonly transportKind: string | undefined;
  readonly reader: 'keeper' | 'member';
  readonly testId?: string;
}

function fixText(
  transportKind: string | undefined,
  reader: UnusableOperationsNoticeProps['reader'],
  t: Translate,
): string {
  if (reader === 'member') {
    return t(
      '请门的维护者改好它在主机上的配置；不用重新授权，也不用重新接入。',
      'Ask the gate’s maintainer to correct its configuration on the host; no new grant or onboarding is needed.',
    );
  }
  return transportKind === 'ssh'
    ? t(
        '在主机上检查它的命令策略文件（GATE_SSH_POLICY_FILE）：这些操作的命令都要有一条规则放行。改好后重启这个门，再点「测试连接」确认；不用重新接入或重新授权。',
        'On the host, check its command policy file (GATE_SSH_POLICY_FILE): the command of each of these operations needs a rule that allows it. Restart the gate, then use “Test connection” to confirm; no new onboarding or grant is needed.',
      )
    : t(
        '在主机上检查这个门的配置，改好后重启它，再点「测试连接」确认；不用重新接入或重新授权。',
        'Check the gate’s configuration on the host and restart it, then use “Test connection” to confirm; no new onboarding or grant is needed.',
      );
}

export function UnusableOperationsNotice({
  health,
  operations = [],
  operationCount,
  transportKind,
  reader,
  testId = 'gate-unusable-operations',
}: UnusableOperationsNoticeProps) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  if (health !== 'misconfigured') return null;
  const folded = operations.length - NAMES_SHOWN;
  const shown = expanded ? operations : operations.slice(0, NAMES_SHOWN);
  return (
    <Notice tone="warn" icon={<Icon name="alert" size="s" />} testId={testId}>
      <div className="stack-s">
        <span>
          {operations.length > 0
            ? t(
                `这个门在运行，但它自己的配置不放行下面 ${operations.length} 个操作，每次调用都会被它拒绝：`,
                `This gate is running, but its own configuration refuses ${operations.length === 1 ? 'the operation' : `the ${operations.length} operations`} below on every call:`,
              )
            : t(
                '这个门在运行，但它自己的配置不放行它的一些操作，调用它们会被它拒绝。',
                'This gate is running, but its own configuration refuses some of its operations on every call.',
              )}
        </span>
        {shown.length > 0 ? (
          <span className="row-wrap">
            {shown.map((name) => (
              <span key={name} className="tag tag-wrap mono" data-testid={`${testId}-name`}>
                {visibleText(name)}
              </span>
            ))}
            {folded > 0 ? (
              <Button
                variant="secondary"
                size="s"
                onClick={() => setExpanded(!expanded)}
                aria-expanded={expanded}
                data-testid={`${testId}-more`}
              >
                {expanded ? t('收起', 'Show fewer') : t(`另有 ${folded} 个`, `${folded} more`)}
              </Button>
            ) : null}
          </span>
        ) : null}
        <span>
          {operations.length > 0 && operationCount > operations.length
            ? `${t('其余操作不受影响。', 'Its other operations are not affected.')}${sentenceGap(t)}`
            : null}
          {fixText(transportKind, reader, t)}
        </span>
      </div>
    </Notice>
  );
}
