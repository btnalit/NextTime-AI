import { type Translate, useT } from '../../lib/i18n.js';
import { InfoLabel } from '../kit/info-tip.js';

/** Legacy 583: an audit row the person's 管理员智能体 wrote in their name — the kernel records the
 *  acting session beside the row's payload (`sessionKind: 'admin_agent'`, `sessionId`). */
export function actedByAdminAgent(payload: unknown): boolean {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload) &&
    (payload as Readonly<Record<string, unknown>>).sessionKind === 'admin_agent'
  );
}

/* components/audit/AdminAgentActingChip (S11 AA4c-3, legacy 583; the AA4 plan F10-3): 「由管理员
 * 智能体代为」 — the actor is still the person (the agent acts as them, within its own ceiling), so
 * an audit row says both. Audit rows show it through `ActingThroughChip` (legacy 666). */

/** The same mark wherever a resource records the admin agent session that made it in the
 *  person's name (S11 AA5b: a connection request's or a Task's `adminAgentSessionId`). */
export function AdminAgentActingMark({
  testId,
  text,
  explained = false,
}: {
  readonly testId: string;
  /** What the mark says, where the surface words it its own way (an audit row: 「经由 管理员智能体」,
   *  legacy 670); 「由管理员智能体代为」 otherwise. */
  readonly text?: string;
  /** Legacy 1143: the mark opens to say what it means — an audit row. Off where it cannot hold a
   *  control (a list row that is one button) or the sentence is written beside it. */
  readonly explained?: boolean;
}) {
  const t = useT();
  const words = text ?? t('由管理员智能体代为', 'By their admin agent');
  if (explained) {
    return (
      <InfoLabel className="chip chip-s chip-warn" testId={testId} tip={adminAgentActingText(t)}>
        {words}
      </InfoLabel>
    );
  }
  return (
    <span className="chip chip-s chip-warn" data-testid={testId}>
      {words}
    </span>
  );
}

/** What the mark means, for a page with room to write it out. */
export function adminAgentActingText(t: Translate): string {
  return t(
    '这一条是这位平台管理员的管理员智能体以本人名义做的',
    'This was done by this platform administrator’s admin agent, in their name',
  );
}
