import type { OperationMode } from '@nexttime/shared';
import { actionOutcomeOfToolResult, topLevelFieldsOf } from './action-outcome.js';
import type { ToolCallRecord } from './tool-call-record.js';
import { toolLabel } from './tool-labels.js';

/** What `platform-extension`'s Worker tool ends a result with when the action waits for a person
 *  (`modes/worker.ts`): the simulated effect comes first, not the request itself. */
const PENDING_NOTE = '\n\npending approval, actionRequestId ';

/** Whether the call handed an action in for approval and did no more: nothing had run when it was
 *  recorded, and the record is not written again once a person answers. */
export function handedInForApproval(record: ToolCallRecord): boolean {
  return record.outcome === 'done' && record.result?.text.includes(PENDING_NOTE) === true;
}

/**
 * lib/tool-call-mode: whether a recorded call read from a gate or asked it to act. The record does
 * not carry the Operation's mode, but the kernel answers the two differently, and the answer is in
 * the record: a read is `{status: 'ok', data, …}` (`observe_operation`), an act is an ActionRequest.
 * `null` for a call that is not a gate's (the runtime's own tools, a capability with a label of its
 * own), and for a gate call whose record holds no answer: it failed, never finished, or kept none.
 */
export function toolCallMode(record: ToolCallRecord): OperationMode | null {
  if (record.outcome !== 'done' || record.name === null || record.result === undefined) return null;
  const { text } = record.result;
  const ofGate = toolLabel(record.name, (zh) => zh) === null;
  if (!ofGate && record.name !== 'request_action') return null;
  if (actionOutcomeOfToolResult(text) !== null || handedInForApproval(record)) return 'execute';
  const fields = topLevelFieldsOf(text);
  return fields.get('status') === 'ok' && fields.has('data') ? 'observe' : null;
}
