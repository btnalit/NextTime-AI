import type { Translate } from './i18n.js';
import { hrefs } from './router.js';

/** The full address of one approval's page in this console — what a nudge sends. */
export function approvalPageUrl(
  actionRequestId: string,
  location: Location = window.location,
): string {
  return `${location.origin}${location.pathname}${hrefs.approval(actionRequestId)}`;
}

/**
 * lib/nudge (design review P1-9): the message a person who cannot approve copies to whoever can —
 * what waits, on what, and the link that opens it. Plain text, one line, so it pastes into any chat
 * or mail as it is. `target` is what a person reads — a gate's name or a scope that says more than
 * the gate — never the gate's own id (the kernel stores that as `resourceScope`; L8a-10).
 */
export function approvalNudgeText(
  request: { readonly kindText: string; readonly target?: string | null; readonly url: string },
  t: Translate,
): string {
  const target = request.target ? request.target : null;
  return t(
    `请帮我审批一个动作：${request.kindText}${target !== null ? `（${target}）` : ''}。在这里打开：${request.url}`,
    `Could you review an action for me: ${request.kindText}${target !== null ? ` (${target})` : ''}? Open it here: ${request.url}`,
  );
}
