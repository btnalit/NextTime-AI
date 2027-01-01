import type {
  ContextEvent,
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { WorkerResultContractSchema, namesASecretField } from '@nexttime/shared';
import type { WorkerResultCapabilityParams, WorkerResultContract } from '@nexttime/shared';
import { type KernelClient, KernelError, refusalText } from '../kernel-client.js';
import { gateToolParameters, toToolParameters } from '../tool-schema.js';
import { BUDGET_HINT_TEXT, BudgetTracker } from './budget.js';
import { type AllowedOperationWire, gateToolDescription, gateToolName } from './gate-tools.js';
import { installReasoningCut } from './reasoning-cut.js';
import { paramNames, renderToolResult } from './tool-result.js';
import { renderRelevantFacts, renderVocabulary } from './vocabulary.js';
import { ToolCallReporter } from './worker-tool-calls.js';

/**
 * `worker` mode (design doc §7.3, §7.4, S2.9 scope): the pi extension registered inside a
 * one-shot Worker container. Unlike `entry` mode (RPC-driven — agent-host writes `prompt`
 * commands over stdio), a Worker has no driver attached to its stdin (`worker-supervisor`, S2.8,
 * only spawns the container and watches its exit status) — this mode drives its own single turn:
 * on `session_start`, it fetches the Handle's allowed Operations (`list_allowed_operations`) and
 * registers one pi tool per Operation, then calls `pi.sendUserMessage(...)` itself to kick the
 * turn off. `context` injects the Task's input and related Facts — published Skills reach pi
 * through its own default skills directory (S2.14/S3.13 mount them straight there), not through
 * this injection. An explicit `report_result` tool call posts the result contract to the kernel
 * (`report_task_result`) *synchronously*, so the model sees the kernel's answer (leftover 42,
 * docs/STATUS.md §4 row 42 — see `REPORT_RESULT_TOOL_NAME`'s `execute` below); when the turn
 * settles, the Worker posts whatever is still unposted (a contract the kernel could not be
 * reached for, or a synthesized fallback when the model never called the tool) and exits the
 * process — a Worker container runs exactly one Task and then is done, there is no second prompt
 * to wait for.
 *
 * S8 W3-K1 (leftover 75 first half, docs/STATUS.md §4 row 75): every gate tool result this mode
 * returns to the model is capped — a real inventory-scan Worker's own raw output alone burned ~120k
 * token (59% of one Task's budget) with no cap. Legacy 967 stage 1: it goes through
 * `tool-result.ts`'s `renderToolResult` — compact JSON, cut by whole items with a note line — and
 * the model is told to report what it has once the Task's token budget is nearly used up
 * (`budget.ts`), one notice after the tool results it follows.
 */

// -------------------------------------------------------------------------------------------
// Gate tool registration (`list_allowed_operations` → one pi tool per Operation, `<gate>.<op>`).
// -------------------------------------------------------------------------------------------

/** Appended to every `pending_approval` gate-tool result — the point-of-use half of
 *  ontology/ops-runner.yaml's "结果以 ActionRequest 状态为准" contract (leftover 43, see the
 *  `pending_approval` branch in `buildGateTool` below for why). */
const PENDING_APPROVAL_GUIDANCE =
  'not executed yet (the simulated effect above is not the real one). If approved, the ' +
  'platform executes it later without you, and you have no tool that reads its final status. ' +
  'When you call report_result, cite this actionRequestId and state that its outcome is ' +
  'determined by the ActionRequest\u2019s status — never report it as failed or not done, and ' +
  'do not re-request it.';

// Naming/sanitization lives in gate-tools.ts (shared with entry mode since the S2.12 fix).
function buildGateTool(
  op: AllowedOperationWire,
  kernelClient: KernelClient,
  usedNames: Set<string>,
): ToolDefinition {
  const { name, label } = gateToolName(op, usedNames);
  const narrowingParams = paramNames(op.operation.params_schema);

  return {
    name,
    label,
    description: gateToolDescription(op, label),
    // An Operation's params_schema is already a JSON Schema object (imported from OpenAPI/MCP/
    // hand-written YAML, `@nexttime/shared`'s OperationSchema) — no Zod-to-JSON-Schema
    // conversion, only the W7 object-schema normalization (tool-schema.ts `gateToolParameters`).
    parameters: gateToolParameters(op.operation.params_schema) as ToolDefinition['parameters'],
    // Leftover 98: an observe-class Operation calls `observe_operation` (as entry / interactive
    // modes and the MCP projection do — a read needs no gate scope, so a Worker of a member with
    // no Grant can still read; worker infrastructure, governance/capability/handles.ts), an
    // execute-class one calls `request_action` (unchanged: an ActionRequest, approval-routed; so
    // does a row with no `mode`, which `request_action` resolves server-side as before). Before
    // this every tool went through `request_action`, which the Worker of an ungranted member never
    // holds. The kernel re-checks the published mode on either path. Deliberately does not catch
    // KernelError — a thrown execute() becomes isError:true, same convention modes/entry.ts's
    // observe tools use.
    async execute(_toolCallId, params) {
      const capability = op.operation.mode === 'observe' ? 'observe_operation' : 'request_action';
      const result = await kernelClient.call<Record<string, unknown>>(capability, {
        gatekeeperId: op.gatekeeperId,
        operation: op.name,
        params,
      });

      if (result.status === 'pending_approval') {
        // S2.9 acceptance: "fake kernel 返回 pending_approval 时工具结果带 simulate 且循环不阻塞" —
        // returned (never thrown), so the agent loop is not blocked waiting on a human decision.
        // Leftover 43 (docs/STATUS.md §4 row 43): the sentence after the id is the point-of-use
        // half of ontology/ops-runner.yaml's "结果以 ActionRequest 状态为准" contract — a real-model
        // Worker that re-observed right after this and saw "unchanged" reported the action as not
        // executed while the approval landed seconds later. A Worker Handle has no tool to read an
        // ActionRequest's later status (`get_action` is human-only, operator role), so the only
        // truthful summary cites the id and defers to the ActionRequest.
        const simulateText =
          result.simulate !== undefined
            ? renderToolResult(result.simulate)
            : '(no simulated effect reported)';
        const actionRequestId = typeof result.id === 'string' ? result.id : 'unknown';
        return {
          content: [
            {
              type: 'text',
              text: `${simulateText}\n\npending approval, actionRequestId ${actionRequestId} — ${PENDING_APPROVAL_GUIDANCE}`,
            },
          ],
          details: result,
        };
      }

      return {
        content: [{ type: 'text', text: renderToolResult(result, { narrowingParams }) }],
        details: result,
      };
    },
  };
}

// -------------------------------------------------------------------------------------------
// context injection: Task input, ontology vocabulary, related Facts (S2.14, legacy 968).
// -------------------------------------------------------------------------------------------

interface WorkerTaskContext {
  readonly taskInput?: unknown;
  readonly facts: readonly unknown[];
  /** S11 GO5d-1: the goal step's output schema (`get_task`'s `outputSchema`), when it has one. */
  readonly outputSchema?: unknown;
  /** S11 GO5d-1: the attempt this one redoes (`get_task`'s `reworkOf`), when it is a rework. */
  readonly reworkOf?: unknown;
  /** Legacy 967 stage 3 (W3-2): the Task this one continues and its handoff (`get_task`'s
   *  `continuationOf`), when it is a continuation. */
  readonly continuationOf?: unknown;
  /** Legacy 968: what its `factsToAssert` may use (`get_task`'s `ontologyVocabulary`). */
  readonly ontologyVocabulary?: unknown;
}

/** At most this much of a refused output goes back into a rework's context. */
const MAX_REFUSED_OUTPUT_CHARS = 2000;

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** S11 GO5d-1: the step's output contract — what `report_result`'s `output` must meet. */
function renderOutputContract(outputSchema: unknown): string | undefined {
  if (!recordOf(outputSchema)) return undefined;
  return [
    '### Output contract',
    'This Task is a step of a goal, and later steps take values from its result. Put your ' +
      'structured result in report_result’s `output` field (a JSON object); it must meet this JSON ' +
      'Schema. The platform refuses a result whose `output` is missing or does not meet it, and ' +
      'names each place to fix — correct `output` and call report_result again. Only a result ' +
      'that lists work left in `unfinished` may leave `output` out: the platform may continue ' +
      'that work in a fresh attempt, and otherwise the step counts it as ending without a result. ' +
      'The fresh attempt reads only the summary, findings and output of that result, so put there ' +
      'the values the rest of the work needs.',
    `\`\`\`json\n${JSON.stringify(outputSchema, null, 2)}\n\`\`\``,
  ].join('\n');
}

/** S11 GO5d-1: what the attempt this one redoes was refused for (`reworkOf`). */
function renderPreviousAttempt(reworkOf: unknown): string | undefined {
  const rework = recordOf(reworkOf);
  if (!rework) return undefined;
  const attempt = typeof rework.attempt === 'number' ? rework.attempt : undefined;
  const label = attempt === undefined ? 'The previous attempt' : `Attempt ${attempt}`;
  const rejected = recordOf(rework.rejectedOutput);
  if (!rejected) {
    // It never reported, or (legacy 967 stage 3, W3-2) it handed off without the output the step
    // asks for and was not continued.
    return [
      '### Previous attempt',
      `${label} of this step ended without a result the platform accepted: no report with an accepted output reached it.`,
      'Do the work again, and call report_result once you are done.',
    ].join('\n');
  }
  const problems = recordArray(rejected.problems).map(
    (problem) => `- ${String(problem.path)}: ${String(problem.message)}`,
  );
  const count = typeof rejected.problemCount === 'number' ? rejected.problemCount : problems.length;
  if (count > problems.length) problems.push(`- … and ${count - problems.length} more`);
  const output =
    rejected.output !== undefined && rejected.output !== null
      ? JSON.stringify(rejected.output, null, 2)
      : undefined;
  return [
    '### Previous attempt',
    `${label} of this step ended without a result the platform accepted.`,
    'Its last report was refused because its `output` did not meet the output contract:',
    ...problems,
    ...(output
      ? [
          'What it reported as `output`:',
          `\`\`\`json\n${output.length > MAX_REFUSED_OUTPUT_CHARS ? `${output.slice(0, MAX_REFUSED_OUTPUT_CHARS)}\n… (cut)` : output}\n\`\`\``,
        ]
      : []),
    'Do the work again, and make sure the `output` you report meets the contract.',
  ].join('\n');
}

/** Legacy 967 stage 3 (W3-3d): one execute request of the chain, as a line — what it was for, on
 *  which instance and gate, and where it stands. */
function renderChainRequest(request: Record<string, unknown>): string {
  const target = recordOf(request.target);
  const identity = Array.isArray(target?.identity) ? target.identity.map(String).join('/') : '';
  const on =
    target && typeof target.objectType === 'string' ? ` on ${target.objectType} ${identity}` : '';
  const failure =
    typeof request.failureKind === 'string' ? `, ${request.failureKind.replaceAll('_', ' ')}` : '';
  const reconciliation = recordOf(request.reconciliation);
  const checked =
    reconciliation && typeof reconciliation.verdict === 'string'
      ? `; checked: ${reconciliation.verdict}${reconciliation.reexecute === true ? ', to run again' : ''}`
      : '';
  return `- ${String(request.operation)}${on} (gate ${String(request.gatekeeperId)}): ${String(request.status)}${failure}${checked}`;
}

/** Legacy 967 stage 3 (W3-2): what the Task this one continues handed off (`continuationOf`) —
 *  its summary, findings and what it left to do. Nothing when it does not read as a handoff.
 *  W3-3d: and the output it gave so far, and the execute requests its chain made — oldest first,
 *  how many older ones the kernel left out — with what may be asked again. A top-level delegation
 *  is continued as a goal step's attempt is, so the text names neither. */
function renderContinuation(continuationOf: unknown): string | undefined {
  const handoff = recordOf(continuationOf);
  if (!handoff || typeof handoff.summary !== 'string') return undefined;
  const strings = (value: unknown): string[] | undefined =>
    Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : undefined;
  const unfinished = strings(handoff.unfinished);
  if (!unfinished || unfinished.length === 0) return undefined;
  const findings = strings(handoff.findings) ?? [];
  const from = typeof handoff.taskId === 'string' ? ` (${handoff.taskId})` : '';
  const output = recordOf(handoff.output);
  const requests = recordArray(handoff.actionRequests);
  const more =
    typeof handoff.moreActionRequests === 'number' && handoff.moreActionRequests > 0
      ? ` (${handoff.moreActionRequests} older ${handoff.moreActionRequests === 1 ? 'one' : 'ones'} not shown)`
      : '';
  return [
    '### Continuing earlier work',
    `This Task continues earlier work${from}, which stopped near its token budget with work left. What it handed off:`,
    `Summary: ${handoff.summary}`,
    ...(findings.length > 0 ? ['Findings:', ...findings.map((item) => `- ${item}`)] : []),
    ...(output
      ? ['Its `output` so far:', `\`\`\`json\n${JSON.stringify(output, null, 2)}\n\`\`\``]
      : []),
    ...(requests.length > 0
      ? [
          `Execute requests made so far, oldest first${more}:`,
          ...requests.map(renderChainRequest),
          'Do not request again an action that ran or still waits for its decision. One rejected, refused, expired or withdrawn, or one that failed before it ran, may be requested again if it is still needed: it is decided again. One whose outcome is unknown is not requested again unless a person decided to run it again, and while nobody has checked it, no other request of its operation is made: list it in `unfinished` for a person to check.',
        ]
      : []),
    'Still to do:',
    ...unfinished.map((item) => `- ${item}`),
    'Pick up from there: do what is still to do without redoing what is done, and report the whole result once you are done. If you stop before the end, list what is left in `unfinished` again.',
  ].join('\n');
}

function renderTaskInput(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input === undefined || input === null) return '(no input)';
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

/** `value` without any field whose name names a secret (`@nexttime/shared`'s `namesASecretField`),
 *  at any depth. */
function withoutSecretFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutSecretFields);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !namesASecretField(key))
        .map(([key, inner]) => [key, withoutSecretFields(inner)]),
    );
  }
  return value;
}

/** Whether `get_task`'s `callerCapabilities` (legacy 761) lets this Worker's Handle call `name`.
 *  A kernel that sends no list (before legacy 761), or anything but an array, does not say: the
 *  call is made as before and the kernel decides. */
export function holdsCapability(callerCapabilities: unknown, name: string): boolean {
  if (!Array.isArray(callerCapabilities)) return true;
  return callerCapabilities.includes(name);
}

/** The `search` query a Worker's context is looked up by: the first 200 characters of its Task
 *  input, with every secret-named field dropped first (review of #549, B3) — the query is a
 *  capability param, kept in the audit trail and shown in the console's audit feed, and a
 *  credential's value is no search term anyway. A string input is used as it is; the kernel's
 *  audit copy of the params scrubs a secret-looking value in it. */
export function toSearchQuery(input: unknown): string {
  const text = typeof input === 'string' ? input : JSON.stringify(withoutSecretFields(input ?? ''));
  return text.slice(0, 200);
}

function renderWorkerContext(ctx: WorkerTaskContext): string {
  const sections = [
    `### Task input\n${renderTaskInput(ctx.taskInput)}`,
    renderOutputContract(ctx.outputSchema),
    renderContinuation(ctx.continuationOf),
    renderPreviousAttempt(ctx.reworkOf),
    // Legacy 968: each at most 4,000 characters (vocabulary.ts).
    renderVocabulary(ctx.ontologyVocabulary),
    renderRelevantFacts(ctx.facts),
  ].filter((section): section is string => section !== undefined);
  return ['## NextTime worker context', ...sections].join('\n\n');
}

/**
 * The Worker context goes in front of the first user message (the kickoff, which refers to it as
 * "above"), not after the last one. It is computed once per run, so at a fixed position it is part
 * of the prefix every later request repeats, and the provider's prompt cache covers it; appended
 * last, it pushed the cache breakpoint onto content the next request no longer had at that spot.
 */
export function withWorkerContextFirst<T extends { readonly role: string }>(
  messages: readonly T[],
  contextMessage: T,
): T[] {
  const firstUser = messages.findIndex((message) => message.role === 'user');
  if (firstUser < 0) return [...messages, contextMessage];
  return [...messages.slice(0, firstUser), contextMessage, ...messages.slice(firstUser)];
}

function logKernelError(error: unknown, capabilityName: string): void {
  const message = error instanceof KernelError ? `${error.kind}: ${error.message}` : String(error);
  // Never interpolates the capability Handle — KernelError's message never carries it.
  console.error(`[nexttime:worker] kernel call "${capabilityName}" failed: ${message}`);
}

// -------------------------------------------------------------------------------------------
// result contract posting.
// -------------------------------------------------------------------------------------------

function extractAssistantText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is { type: 'text'; text: string } => {
      const candidate = part as { type?: unknown; text?: unknown };
      return candidate.type === 'text' && typeof candidate.text === 'string';
    })
    .map((part) => part.text)
    .join('\n')
    .trim();
}

function latestAssistantSummary(messages: readonly unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: unknown; content?: unknown } | undefined;
    if (!message || message.role !== 'assistant') continue;
    const text = extractAssistantText(message.content);
    if (text) return text;
  }
  return '';
}

/** What `report_task_result` answers on success (`ReportTaskResultWireSchema`, packages/shared/
 *  src/wire/task.ts) — only the fields this mode reads back; the wire shape is strict but this
 *  side stays tolerant, the kernel is the authority. */
interface ReportTaskResultOutcome {
  readonly id?: string;
  readonly status?: string;
  readonly factIds?: readonly string[];
  readonly factsRejected?: unknown;
  readonly proposedOperationsRejected?: unknown;
  readonly evidenceDropped?: unknown;
}

/** The per-entry refusals `application/task/result.ts` records in `tasks.result` (S5.6 #208 /
 *  #211: `factsRejected[]` / `proposedOperationsRejected[]` / `evidenceDropped[]`), taken from
 *  `report_task_result`'s own answer. Legacy 650: never read back through `get_task` — the report
 *  completes the Task and revokes this WorkerRun's Handle in the same transaction, so every read
 *  after it is refused (401); a kernel from before the answer carried them simply shows none.
 *  Shapes are loose on purpose: an unexpected field never breaks the echo, it just is not
 *  rendered. */
interface StoredResultRejections {
  readonly factsRejected: readonly Record<string, unknown>[];
  readonly proposedOperationsRejected: readonly Record<string, unknown>[];
  readonly evidenceDropped: readonly number[];
}

function recordArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null,
  );
}

function extractStoredRejections(outcome: ReportTaskResultOutcome): StoredResultRejections {
  return {
    factsRejected: recordArray(outcome.factsRejected),
    proposedOperationsRejected: recordArray(outcome.proposedOperationsRejected),
    evidenceDropped: Array.isArray(outcome.evidenceDropped)
      ? outcome.evidenceDropped.filter((entry): entry is number => typeof entry === 'number')
      : [],
  };
}

/** One line per refused entry, in the contract's own index space so the model can match them
 *  to what it sent. `reason` is the kernel's own enum (`ResultFactRejectionReason` — the S5.1
 *  ontology guard's reasons, `assert_fact_not_declared` (legacy 1186), `meta_ontology_type` for I16,
 *  `object_not_found`; `gatekeeper_not_found`, `invalid_operation_name`,
 *  `operation_identity_conflict`, `unstorable_text` for proposals); `detail` is its free-text
 *  explanation when present. */
function renderRejections(rejections: StoredResultRejections): string[] {
  const lines: string[] = [];
  for (const fact of rejections.factsRejected) {
    const where = `factsToAssert[${String(fact.index)}]`;
    const linkType = typeof fact.linkType === 'string' ? ` (${fact.linkType})` : '';
    const detail = typeof fact.detail === 'string' ? ` — ${fact.detail}` : '';
    const expected = Array.isArray(fact.expected)
      ? ` — expected ${JSON.stringify(fact.expected)}`
      : '';
    // Legacy 968: for an undeclared LinkType, what is declared between the two types instead.
    const declared = Array.isArray(fact.declaredBetween)
      ? ` — declared between these types: ${JSON.stringify(fact.declaredBetween)}`
      : '';
    lines.push(`- ${where}${linkType}: ${String(fact.reason)}${detail}${expected}${declared}`);
  }
  for (const proposal of rejections.proposedOperationsRejected) {
    const gatekeeperId =
      typeof proposal.gatekeeperId === 'string' ? ` (gatekeeperId ${proposal.gatekeeperId})` : '';
    const detail = typeof proposal.detail === 'string' ? ` — ${proposal.detail}` : '';
    lines.push(
      `- proposedOperations[${String(proposal.index)}]${gatekeeperId}: ${String(proposal.reason)}${detail}`,
    );
  }
  for (const index of rejections.evidenceDropped) {
    lines.push(`- evidence[${index}]: dropped (its factIndex points outside factsToAssert)`);
  }
  return lines;
}

function renderAccepted(
  contract: WorkerResultContract,
  outcome: ReportTaskResultOutcome,
  rejections: StoredResultRejections,
): string {
  const taskLabel = outcome.id ? `Task ${outcome.id}` : 'the Task';
  const status = outcome.status ? ` is ${outcome.status}` : ' accepted the result';
  const attempted = contract.factsToAssert?.length ?? 0;
  const written = outcome.factIds?.length;
  const factsLine =
    attempted > 0 && written !== undefined
      ? ` ${written} of ${attempted} factsToAssert written as Facts.`
      : '';
  const rejectionLines = renderRejections(rejections);
  const rejectionText =
    rejectionLines.length > 0
      ? `\n\nRefused by the platform (recorded on the Task, never written — the Task still completed):\n${rejectionLines.join('\n')}`
      : '';
  return `Result contract accepted — ${taskLabel}${status}.${factsLine}${rejectionText}`;
}

/** `invalid_params` (400) is the one kernel rejection class the model can fix by re-sending a
 *  corrected contract; `forbidden` (403 — the Handle's session is not this Task's WorkerRun) and
 *  `illegal_transition` (409 — the Task is not in a state that accepts a result) are not fixable
 *  from inside the Worker, and re-sending the same contract would only repeat them. */
function isFixableByTheModel(error: KernelError): boolean {
  return error.code === 'invalid_params';
}

/** How many fixable rejections `report_result` surfaces as a retryable (`isError`) tool result
 *  before it ends the turn regardless. pi only sets `isError` on a throw, and a throw cannot
 *  `terminate` the tool batch — so a Worker that keeps re-sending a rejected contract (a
 *  scripted fake-llm Worker literally replays its last step; a real model can ignore the hint)
 *  would otherwise spin against the kernel until its duration limit. Two corrections is what a
 *  fixable 400 realistically needs. */
const MAX_FIXABLE_REJECTIONS_SURFACED = 2;

/** The message a kernel `{ok:false}` on `report_task_result` becomes for the model. Never
 *  interpolates the Handle — `KernelError.message` never carries it. */
function describeKernelRejection(error: KernelError, willAcceptRetry: boolean): string {
  const code = error.code ?? error.kind;
  const head = `report_result: the platform rejected this result contract — ${refusalText(code, error.message)}.`;
  if (willAcceptRetry) {
    return `${head} Correct the contract and call report_result again.`;
  }
  if (isFixableByTheModel(error)) {
    return `${head} Rejected ${MAX_FIXABLE_REJECTIONS_SURFACED + 1} times — ending this turn; the last contract is re-sent as-is when the turn ends.`;
  }
  return `${head} This cannot be fixed from inside this Worker — ending this turn (the contract is re-sent once as-is when the turn ends; the platform records the Task outcome).`;
}

export interface WorkerModeOptions {
  readonly kernelClient: KernelClient;
  readonly workspaceId: string;
  readonly taskId: string;
}

const REPORT_RESULT_TOOL_NAME = 'report_result';
const BUDGET_NOTICE_TYPE = 'nexttime-worker-budget-notice';

const KICKOFF_MESSAGE =
  'Begin working on your assigned Task now — see "Task input" under "## NextTime worker context" ' +
  'above for what you were asked to do.';

export function registerWorkerMode(pi: ExtensionAPI, options: WorkerModeOptions): void {
  let taskContext: WorkerTaskContext | undefined;
  /** The last contract the model gave `report_result` — what `agent_settled` re-sends if no
   *  post has succeeded by then (the kernel was unreachable, or it rejected it and the model
   *  never sent a corrected one). */
  let pendingResultContract: WorkerResultContract | undefined;
  let latestTurnSummary = '';
  /** A `report_task_result` call succeeded (from the tool or from `agent_settled`) — the Task is
   *  complete, nothing may be posted again. Distinct from `settled` below on purpose (leftover
   *  42): the tool now sets this, and `agent_settled` must still run its exit exactly once. */
  let resultPosted = false;
  /** `agent_settled` has run (the process exit is scheduled) — guards a double fire. */
  let settled = false;
  /** Fixable kernel rejections already thrown back to the model — see
   *  `MAX_FIXABLE_REJECTIONS_SURFACED`. */
  let fixableRejectionsSurfaced = 0;
  /** Legacy 155: the run's tool calls, reported as they finish (worker-tool-calls.ts). */
  const toolCalls = new ToolCallReporter(options.kernelClient, logKernelError);
  /** Legacy 967: what the kernel will charge this Task, and when to tell the model to wrap up
   *  (budget.ts). */
  const budget = new BudgetTracker();

  async function postResultContract(
    contract: WorkerResultContract,
    sessionJsonlPath: string | undefined,
  ): Promise<ReportTaskResultOutcome> {
    const payload: WorkerResultCapabilityParams = {
      ...contract,
      ...(sessionJsonlPath ? { sessionJsonlPath } : {}),
    };
    // Legacy 155: accepting the result ends the run and revokes its Handle — every finished tool
    // call goes first, and none after.
    await toolCalls.flush();
    const outcome = await options.kernelClient.call<ReportTaskResultOutcome>(
      'report_task_result',
      payload,
    );
    resultPosted = true;
    toolCalls.close();
    console.log('nexttime-worker check=report_task_result result=ok');
    return outcome ?? {};
  }

  // report_result is static (its schema does not depend on any kernel round trip) — registered
  // eagerly, unlike the gate tools below (session_start, after list_allowed_operations resolves).
  pi.registerTool({
    name: REPORT_RESULT_TOOL_NAME,
    label: REPORT_RESULT_TOOL_NAME,
    description:
      'Report this Task’s final result contract back to the platform ' +
      '({summary, output?, findings?, factsToAssert?, evidence?, artifacts?, proposedSkill?, ' +
      'proposedOperations?, unfinished?}). When you stop before the task is done, list what is ' +
      'still to do in `unfinished`, one item each; leave it out when the task is done. When the ' +
      'worker context has an "Output contract", put the ' +
      'structured result in `output` — it must meet that schema. When it has an "Ontology ' +
      'vocabulary", every factsToAssert entry uses a LinkType listed there between Objects of its ' +
      'types; a conclusion it cannot express goes in findings. Call this once, when you are ' +
      'done — the platform answers immediately (accepted, or why it was rejected) and the agent ' +
      'loop ends after an accepted call.',
    parameters: toToolParameters(WorkerResultContractSchema),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const parsed = WorkerResultContractSchema.safeParse(params);
      if (!parsed.success) {
        // Thrown (not returned) so pi maps it to isError:true and the model can retry with
        // corrected params — never silently drops a malformed contract.
        throw new Error(
          `report_result: invalid contract — ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
        );
      }
      pendingResultContract = parsed.data;

      if (resultPosted) {
        // A second call after an accepted one: the Task is already complete and the kernel would
        // answer 409 — say so rather than re-posting.
        return {
          content: [
            {
              type: 'text',
              text: 'Result contract already accepted by the platform — nothing more to report.',
            },
          ],
          details: parsed.data,
          terminate: true,
        };
      }

      // Leftover 42 (docs/STATUS.md §4 row 42): post *now*, inside the tool call, so a kernel
      // rejection reaches the model as this tool's own error instead of a log line it can never
      // see. Before this, the tool answered "recorded" and the real POST only happened in
      // agent_settled below — the 2026-09-18 real-model rounds lost whole results to 400s the
      // Worker had already exited on. `sessionJsonlPath` comes from this call's own ctx, the same
      // `getSessionFile()` agent_settled reads.
      const sessionJsonlPath = ctx?.sessionManager?.getSessionFile?.();
      let outcome: ReportTaskResultOutcome;
      try {
        outcome = await postResultContract(parsed.data, sessionJsonlPath);
      } catch (error) {
        logKernelError(error, 'report_task_result');
        if (error instanceof KernelError && error.kind === 'capability_error') {
          // The kernel's own `{ok:false}`. This never changes the S2.7 property "a kernel 4xx
          // must not trigger a requeue": pi catches a tool's throw into the tool *result* (the
          // process keeps running), a returned result ends the loop normally, and agent_settled
          // below still exits 0 unconditionally — the only exit code worker-supervisor ever sees
          // from this path is 0.
          const willAcceptRetry =
            isFixableByTheModel(error) &&
            fixableRejectionsSurfaced < MAX_FIXABLE_REJECTIONS_SURFACED;
          if (willAcceptRetry) {
            // 400 invalid_params: thrown, so pi maps it to isError:true and the model reads the
            // code + message and re-sends a corrected contract.
            fixableRejectionsSurfaced += 1;
            throw new Error(describeKernelRejection(error, true));
          }
          // 403 forbidden / 409 illegal_transition / anything else, or a fixable rejection the
          // model has already been shown MAX_FIXABLE_REJECTIONS_SURFACED times: nothing further
          // the model can do, so the turn ends here with the kernel's answer in the tool result
          // (see MAX_FIXABLE_REJECTIONS_SURFACED for why this is a return, not a throw).
          // agent_settled re-sends the pending contract once and exits 0.
          return {
            content: [{ type: 'text', text: describeKernelRejection(error, false) }],
            details: { rejected: { code: error.code, message: error.message } },
            terminate: true,
          };
        }
        // network / timeout / malformed response: nothing the model can act on. Keep the contract
        // recorded and let agent_settled re-send it once the turn ends (the pre-leftover-42
        // behaviour, now only for this class).
        return {
          content: [
            {
              type: 'text',
              text: 'Result contract recorded; the platform could not be reached right now — it will be re-sent when this turn ends.',
            },
          ],
          details: parsed.data,
          terminate: true,
        };
      }

      const rejections = extractStoredRejections(outcome);
      return {
        content: [{ type: 'text', text: renderAccepted(parsed.data, outcome, rejections) }],
        details: { ...outcome, ...rejections },
        // Stops the agent loop after this tool batch (structured-output.ts's own pattern) —
        // agent_settled below only exits the process now that the POST already happened here.
        terminate: true,
      };
    },
  });

  pi.on('session_start', async (_event, ctx: ExtensionContext) => {
    // Every tool already registered (pi's built-ins, `report_result`) keeps its name: a gate tool
    // that would sanitize onto one takes a fallback instead of replacing it (legacy 768).
    const usedNames = new Set<string>(pi.getAllTools().map((tool) => tool.name));
    try {
      const response = await options.kernelClient.call<{ items: AllowedOperationWire[] }>(
        'list_allowed_operations',
        {},
      );
      for (const op of response.items ?? []) {
        pi.registerTool(buildGateTool(op, options.kernelClient, usedNames));
      }
    } catch (error) {
      // A Worker with zero gate tools can still observe via context and report a result — degrade,
      // never crash the whole container over a transient kernel outage at startup.
      logKernelError(error, 'list_allowed_operations');
    }

    try {
      pi.sendUserMessage(KICKOFF_MESSAGE);
    } catch (error) {
      // Nothing else will ever drive this session's first turn (no RPC `prompt` driver, S2.8) — if
      // this fails, the container should not just hang until worker-supervisor's timeout.
      console.error(
        `[nexttime:worker] sendUserMessage failed at session_start: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (ctx.hasUI) ctx.ui.notify('nexttime: failed to start the Worker turn', 'error');
    }
  });

  pi.on('context', async (event) => {
    if (!taskContext) {
      try {
        const task = await options.kernelClient.call<{
          input?: unknown;
          outputSchema?: unknown;
          reworkOf?: unknown;
          continuationOf?: unknown;
          callerCapabilities?: unknown;
          ontologyVocabulary?: unknown;
          tokenBudget?: unknown;
          tokensUsed?: unknown;
          tokensCounted?: unknown;
          cacheReadPermille?: unknown;
        }>('get_task', {
          taskId: options.taskId,
        });
        let facts: readonly unknown[] = [];
        // Legacy 761: the kernel says which capabilities this Worker's Handle holds; without
        // `search` the call would only be refused (`not_in_scope`: an error in the kernel's log and
        // a refusal in the audit, as if the Worker reached past its grant), so it is not made. A
        // kernel that says nothing (before legacy 761) is asked, as before.
        if (holdsCapability(task.callerCapabilities, 'search')) {
          try {
            // S3.7 wire fix (docs/wire-contract-conventions.md §3): `search` now returns
            // `{items}`, same envelope every list-shaped capability uses (was a bare array).
            const searchResult = await options.kernelClient.call<{ items?: unknown[] }>('search', {
              query: toSearchQuery(task.input),
            });
            facts = searchResult.items ?? [];
          } catch (error) {
            logKernelError(error, 'search');
          }
        }
        // Legacy 155: and whether its Handle may report the run's tool calls.
        toolCalls.setCallerCapabilities(task.callerCapabilities);
        // Legacy 967: the budget, what the kernel has counted so far and its weight, read once.
        budget.start(task);
        taskContext = {
          taskInput: task.input,
          facts,
          outputSchema: task.outputSchema,
          reworkOf: task.reworkOf,
          continuationOf: task.continuationOf,
          ontologyVocabulary: task.ontologyVocabulary,
        };
      } catch (error) {
        // A failed get_task must degrade to "no injected context", never break the turn — and
        // must not be cached, so the next context call (if any) retries.
        logKernelError(error, 'get_task');
        return undefined;
      }
    }

    const text = renderWorkerContext(taskContext);
    const contextMessage: (typeof event.messages)[number] = {
      role: 'custom',
      customType: 'nexttime-worker-context',
      content: text,
      display: false,
      timestamp: Date.now(),
    };
    return { messages: withWorkerContextFirst(event.messages, contextMessage) };
  });
  installReasoningCut(pi, { component: 'worker' });

  // Legacy 967: once most of the budget is used, one notice after the tool results. It is a message
  // of the session (legacy 1191), so every later call repeats it where it stands; put into each
  // request by the hook above it moved to the end every time.
  const notice = {
    customType: BUDGET_NOTICE_TYPE,
    content: BUDGET_HINT_TEXT,
    display: false,
  } as const;
  /** Another model call follows the one that just ended (its tools have run). */
  let callFollows = false;

  /** Whether to say it now: not while the conversation still has it (compaction can take it). */
  function noticeDue(messages: readonly ContextEvent['messages'][number][]): boolean {
    if (!budget.shouldHint()) return false;
    if (messages.some((one) => one.role === 'custom' && one.customType === BUDGET_NOTICE_TYPE))
      return false;
    console.log(
      `nexttime-worker check=budget_notice result=shown charged=${budget.charged} budget=${budget.limit}`,
    );
    return true;
  }

  // Comes after `message_end`, which counted the call.
  pi.on('turn_end', (event) => {
    callFollows = event.outcome === 'completed' && event.toolResults.length > 0;
    if (!callFollows || !noticeDue(event.context.contextMessages)) return undefined;
    return { entries: [...event.entries, { type: 'custom_message', ...notice }] };
  });

  // Legacy 967: every call the kernel charges this Task, as it finishes (budget.ts).
  pi.on('message_end', (event) => {
    if (event.message.role === 'assistant') budget.recordCall(event.message.usage);
  });
  pi.on('session_before_compact', (event, ctx) => {
    budget.compactionStarting(event.preparation, ctx.model?.maxTokens);
  });
  pi.on('session_compact', (event, ctx) => {
    budget.compactionEnded(event.compactionEntry.usage);
    // After the last call nothing is said: a queued message would start another one.
    if (!callFollows && !event.willRetry) return;
    if (noticeDue(ctx.sessionManager.buildSessionProjection().messages))
      pi.sendMessage(notice, { deliverAs: 'steer' });
  });
  pi.on('session_compact_failed', () => {
    budget.compactionFailed();
  });
  pi.on('cache_warming_decision', (event) => {
    if (event.action === 'warm') budget.warmingRefresh();
  });

  // Legacy 155: each tool call's start and end, for the run's records (worker-tool-calls.ts).
  pi.on('tool_execution_start', (event) => {
    toolCalls.started(event);
  });
  pi.on('tool_execution_end', (event) => {
    toolCalls.ended(event);
  });

  pi.on('agent_end', (event) => {
    callFollows = false;
    const summary = latestAssistantSummary(event.messages);
    if (summary) latestTurnSummary = summary;
  });

  pi.on('agent_settled', async (_event, ctx: ExtensionContext) => {
    if (settled) return;
    settled = true;

    // Fallback post — only when nothing has been accepted yet: the model never called
    // report_result (synthesized contract from its final message), the kernel could not be
    // reached from the tool, or the kernel rejected the tool's contract and the model ended its
    // turn without a corrected one (re-sent as-is: a transient cause may have cleared; a
    // repeated rejection is logged and the reaper's `no_result` path handles the Task).
    if (!resultPosted) {
      // Legacy 155: calls still open did not finish; reported so before the result (whose
      // acceptance revokes the Handle the report is made with).
      await toolCalls.settle(REPORT_RESULT_TOOL_NAME);
      const contract: WorkerResultContract = pendingResultContract ?? {
        summary:
          latestTurnSummary ||
          '(the Worker finished with no report_result call and no final message)',
        findings: [],
        factsToAssert: [],
        evidence: [],
        artifacts: [],
      };
      try {
        await postResultContract(contract, ctx.sessionManager?.getSessionFile?.());
      } catch (error) {
        // Never let a failed report turn into a non-zero exit — that would trigger the S2.7
        // requeue-once path (a fresh WorkerRun re-running whatever this one already did,
        // including any already-committed gate actions). The reaper's own `failed: no_result`
        // path already handles "exited 0 but the Task was never completed" cleanly.
        logKernelError(error, 'report_task_result');
        console.log('nexttime-worker check=report_task_result result=fail');
      }
    }

    // A Worker container runs exactly one Task, then exits — nothing else will ever drive a
    // second prompt over this session's (non-existent) stdin driver. setImmediate gives any
    // already-queued stdout writes (this session's own agent_settled RPC notification included) a
    // turn to flush before the process ends. Always reached, whichever path posted the result —
    // an accepted post from the tool must not leave the container waiting for a timeout.
    setImmediate(() => process.exit(0));
  });
}
