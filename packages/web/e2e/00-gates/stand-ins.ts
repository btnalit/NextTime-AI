import { getCapability } from '@nexttime/shared';
import type { Page } from '@playwright/test';
import { FIXED_NOW } from '../lib/determinism.js';

/**
 * e2e/00-gates/stand-ins.ts (legacy 1022): the made-up reads behind the screenshot gate's "with
 * data" states. When the gates run first in the suite, the CI workspace has no Operation (its gate
 * instances are discovered, not enabled), no connection request and no fact between two objects,
 * so those surfaces could only be captured empty — and three console changes shipped with no
 * baseline that showed them (#1668, #1669, #1670). Each state stands in for the one or two reads
 * that page needs and leaves every other read to the real stack.
 *
 * Every answer is parsed with the capability's own result contract before it is served
 * (`gate-absence.spec.ts` does the same), so a wire change that the fixtures no longer match fails
 * the state at once instead of rendering something the kernel could never send. Stand-in calls are
 * recorded `via: 'stub'` by `lib/test.ts`, so they never count as observed capability coverage.
 */

/** Serves `result` for every call of capability `name` on this page. */
export async function standIn(page: Page, name: string, result: unknown): Promise<void> {
  await standInFor(page, name, () => result);
}

/** Serves what `answerFor` returns for each call's params — a read keyed by its argument, or one
 *  that waits on something the page reads first (the signed-in owner's id). */
export async function standInFor(
  page: Page,
  name: string,
  answerFor: (params: Record<string, unknown>) => unknown,
): Promise<void> {
  const contract = getCapability(name)?.resultSchema;
  if (!contract) throw new Error(`no result contract for ${name}`);
  await page.route(`**/api/cap/${name}`, async (route) => {
    const params = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
    const result = contract.parse(await answerFor(params));
    await route.fulfill({ json: { ok: true, result } });
  });
}

/** An instant `minutes` before the frozen clock (`lib/determinism.ts`), as the wire writes it. */
export function before(minutes: number): string {
  return new Date(FIXED_NOW.getTime() - minutes * 60_000).toISOString();
}

// --- 能力目录 · Operation ------------------------------------------------------------------------

/** Two gates share the name 「orders」: the rows and the system filter add each one's short id. */
export const ORDERS_EU = '6a0e0000-0000-4000-8000-0000000000a1';
const ORDERS_US = '6a0e0000-0000-4000-8000-0000000000b2';
const BILLING = '6a0e0000-0000-4000-8000-0000000000c3';

export const GATEKEEPERS = [
  { id: ORDERS_EU, name: 'orders', kind: 'mcp', status: 'active', createdAt: before(9 * 24 * 60) },
  { id: ORDERS_US, name: 'orders', kind: 'http', status: 'active', createdAt: before(8 * 24 * 60) },
  { id: BILLING, name: 'billing', kind: 'cli', status: 'active', createdAt: before(7 * 24 * 60) },
].map((gate) => ({ ...gate, operationCount: 0 }));

const RESOURCES = [
  { key: 'order', zh: '订单' },
  { key: 'refund', zh: '退款' },
  { key: 'invoice', zh: '发票' },
  { key: 'customer', zh: '客户' },
  { key: 'shipment', zh: '发货单' },
  { key: 'payment', zh: '付款' },
  { key: 'ledger', zh: '台账' },
] as const;
const VERBS = [
  { key: 'list', zh: '列出', mode: 'observe', blastRadius: 'low' },
  { key: 'get', zh: '读取一条', mode: 'observe', blastRadius: 'low' },
  { key: 'sync', zh: '重新同步', mode: 'execute', blastRadius: 'medium' },
  { key: 'retry', zh: '重试失败的', mode: 'execute', blastRadius: 'medium' },
  { key: 'cancel', zh: '取消', mode: 'execute', blastRadius: 'high' },
] as const;
const GATES = [ORDERS_EU, ORDERS_US, BILLING] as const;

/** 35 resource × verb pairs, every fourth on all three gates: 53 rows, more than one page
 *  (`OPERATION_PAGE`, 50) so the list ends in 「再显示」, with every mode, impact and status the
 *  filters offer. */
export const OPERATIONS = RESOURCES.flatMap((resource, r) =>
  VERBS.flatMap((verb, v) => {
    const index = r * VERBS.length + v;
    const gates = index % 4 === 0 ? GATES : [GATES[index % GATES.length] as string];
    return gates.map((gatekeeperId, g) => ({
      gatekeeperId,
      name: `${resource.key}.${verb.key}`,
      description: `${verb.zh}${resource.zh}`,
      mode: verb.mode,
      blastRadius: verb.blastRadius,
      autoApprovable: verb.mode === 'observe',
      version: 1 + ((index + g) % 3),
      status: (index + g) % 9 === 4 ? 'draft' : (index + g) % 17 === 8 ? 'deprecated' : 'published',
    }));
  }),
);

// --- 审批中心 · 连接申请 --------------------------------------------------------------------------

/** One request for a new address and one to enable a platform gate here, both still open. The
 *  requester is a real Principal of the stack (`requestedBy`), so its chip resolves as it would. */
export function connectionRequests(requestedBy: string) {
  return [
    {
      id: '6b0e0000-0000-4000-8000-0000000000d1',
      status: 'requested',
      kind: 'http',
      target: 'https://tickets.example.com/api',
      requestedBy,
      gatekeeperId: null,
      completedBy: null,
      requestedAt: before(26 * 60),
      completedAt: null,
    },
    {
      id: '6b0e0000-0000-4000-8000-0000000000d2',
      status: 'requested',
      kind: 'mcp',
      gateInstance: { gateId: 'ci-spare-mcp', displayName: 'CI spare MCP' },
      requestedBy,
      gatekeeperId: null,
      completedBy: null,
      requestedAt: before(2 * 60),
      completedAt: null,
    },
  ];
}

// --- 模型与配额 · 审批策略 -------------------------------------------------------------------------

/** Six rules set by the signed-in owner: each impact, each handling, one for every system, one
 *  「总是允许」 whose action has a newer version and one whose action is no longer published. */
export function approvalRules(setBy: string) {
  const rule = (n: number, overrides: Record<string, unknown>) => ({
    id: `6b0e0000-0000-4000-8000-0000000000e${n}`,
    gatekeeperId: BILLING,
    actionKindTag: 'invoice.sync',
    blastRadius: 'medium',
    autoApprove: false,
    requesterCanApprove: null,
    setBy,
    createdAt: before(n * 24 * 60),
    updatedAt: before(n * 24 * 60),
    operationVersion: null,
    publishedOperationVersion: 1,
    autoApproveConsent: 'current',
    ...overrides,
  });
  return [
    rule(1, { autoApprove: true, operationVersion: 1 }),
    rule(2, {
      actionKindTag: 'payment.cancel',
      blastRadius: 'high',
      requesterCanApprove: false,
    }),
    rule(3, {
      gatekeeperId: null,
      actionKindTag: 'refund.cancel',
      blastRadius: 'high',
      requesterCanApprove: false,
      publishedOperationVersion: null,
    }),
    rule(4, {
      gatekeeperId: ORDERS_EU,
      actionKindTag: 'order.sync',
      autoApprove: true,
      operationVersion: 1,
      publishedOperationVersion: 2,
      autoApproveConsent: 'definition_changed',
    }),
    rule(5, {
      actionKindTag: 'ledger.export',
      blastRadius: 'low',
      autoApprove: true,
      operationVersion: 2,
      publishedOperationVersion: null,
      autoApproveConsent: 'definition_changed',
    }),
    rule(6, {
      gatekeeperId: ORDERS_EU,
      actionKindTag: 'shipment.retry',
      requesterCanApprove: true,
    }),
  ];
}

/** The published actions beside those rules. `OPERATIONS` has no `order.sync` on `ORDERS_EU`, and
 *  the page judges the suspended rule by the impact of the version published there now; that
 *  system describes nothing, so the row shows the action's name alone. */
export const APPROVAL_OPERATIONS = [
  ...OPERATIONS,
  {
    gatekeeperId: ORDERS_EU,
    name: 'order.sync',
    description: '',
    mode: 'execute',
    blastRadius: 'medium',
    autoApprovable: false,
    version: 2,
    status: 'published',
  },
];

// --- 系统与授权 · 已接入 --------------------------------------------------------------------------

/** Four more, so the list is long enough to have its search box. */
const MORE_SYSTEMS = ['crm', 'ledger', 'shipping', 'warehouse'].map((name, i) => ({
  id: `6a0e0000-0000-4000-8000-0000000000d${i}`,
  name,
}));

/** What the console reads for six connected systems, `orders` granted to the signed-in owner. */
export function connectedSystems(owner: string) {
  const reach = (gateId: string, name: string, granted: boolean) => ({
    gateId,
    name,
    granted,
    publishedOperationCount: 5,
    observeOperationCount: 2,
    executeOperationCount: 3,
    disabledOperations: [],
    definitionMismatch: [],
    excludedByPolicy: false,
    excludedByProfile: false,
    inEntryScope: true,
    workerDefinitionIds: [],
    ...(granted ? { status: 'direct' } : { status: 'unreachable', reason: 'not_granted' }),
  });
  const operations = [ORDERS_EU, BILLING].flatMap((gatekeeperId) =>
    VERBS.map((verb) => ({
      gatekeeperId,
      name: `${gatekeeperId === BILLING ? 'invoice' : 'order'}.${verb.key}`,
      description: `${verb.zh}${gatekeeperId === BILLING ? '发票' : '订单'}`,
      mode: verb.mode,
      blastRadius: verb.blastRadius,
      autoApprovable: verb.mode === 'observe',
      version: 1,
      status: 'published',
      origin: 'import',
    })),
  );
  const gatekeepers = [
    ...GATEKEEPERS.filter((gate) => gate.id !== ORDERS_US),
    ...MORE_SYSTEMS.map((system) => ({
      ...system,
      kind: 'http',
      status: 'active',
      createdAt: before(6 * 24 * 60),
      operationCount: 5,
    })),
  ];
  return {
    readiness: {
      principalId: owner,
      ready: true,
      missing: [],
      gates: [
        reach(ORDERS_EU, 'orders', true),
        reach(BILLING, 'billing', false),
        ...MORE_SYSTEMS.map(({ id, name }) => reach(id, name, false)),
      ],
      workers: [],
    },
    operations,
    gatekeepers,
    grants: [
      {
        id: '6c0e0000-0000-4000-8000-0000000000e1',
        principalId: owner,
        resourceType: 'gatekeeper',
        resourceId: ORDERS_EU,
        scope: {},
        status: 'active',
        grantedBy: owner,
        createdAt: before(3 * 24 * 60),
        revokedAt: null,
        expiresAt: null,
      },
    ],
    gatekeeper: (gatekeeperId: unknown) => {
      const gate = gatekeepers.find((row) => row.id === gatekeeperId);
      if (!gate) throw new Error(`no gate ${String(gatekeeperId)}`);
      return {
        ...gate,
        operationDigestCheck: 'declared',
        health: 'ok',
        operations: operations.filter((operation) => operation.gatekeeperId === gate.id),
      };
    },
  };
}

// --- 图谱 · 一个对象的邻居 ------------------------------------------------------------------------

export const GRAPH_CENTRE = '6c0e0000-0000-4000-8000-000000000001';

function graphObject(id: string, objectType: string, name: string, lastObservedAt: string | null) {
  return {
    id,
    objectType,
    identityKey: { name },
    properties: { name },
    createdAt: before(30 * 24 * 60),
    updatedAt: before(60),
    lastObservedAt,
  };
}

/** The focused host and five neighbours, one for each freshness the picture draws: observed
 *  minutes ago, days ago, never observed (asserted), and two that share a relation type. */
export const GRAPH_OBJECTS = [
  graphObject(GRAPH_CENTRE, 'Host', 'web-01', before(10)),
  graphObject('6c0e0000-0000-4000-8000-000000000002', 'Container', 'api', before(10)),
  graphObject('6c0e0000-0000-4000-8000-000000000003', 'Container', 'worker', before(12)),
  graphObject('6c0e0000-0000-4000-8000-000000000004', 'Volume', 'pgdata', before(4 * 24 * 60)),
  graphObject('6c0e0000-0000-4000-8000-000000000005', 'Network', 'backend', null),
  graphObject('6c0e0000-0000-4000-8000-000000000006', 'Service', 'billing-sync', before(30)),
] as const;

const COLLECTOR = '6d0e0000-0000-4000-8000-000000000001';

function graphFact(
  n: number,
  linkType: string,
  sourceObjectId: string,
  targetObjectId: string,
  lastObservedAt: string | null,
) {
  const observed = lastObservedAt !== null;
  return {
    id: `6e0e0000-0000-4000-8000-00000000000${n}`,
    linkType,
    sourceObjectId,
    targetObjectId,
    properties: {},
    validFrom: before(7 * 24 * 60),
    validUntil: null,
    recordedAt: before(7 * 24 * 60),
    supersededAt: null,
    invalidatedAt: null,
    invalidationReason: null,
    supersedesId: null,
    epistemicStatus: observed ? 'observed' : 'asserted',
    confidence: observed ? 0.95 : null,
    activityId: `6f0e0000-0000-4000-8000-00000000000${n}`,
    assertedBy: COLLECTOR,
    verifiedBy: null,
    observationId: observed ? `6f1e0000-0000-4000-8000-00000000000${n}` : null,
    lastObservationId: observed ? `6f2e0000-0000-4000-8000-00000000000${n}` : null,
    lastObservedAt,
  };
}

const [centre, api, worker, pgdata, backend, billingSync] = GRAPH_OBJECTS.map((each) => each.id);

export const GRAPH_FACTS = [
  graphFact(1, 'runs_on', api as string, centre as string, before(10)),
  graphFact(2, 'runs_on', worker as string, centre as string, before(12)),
  graphFact(3, 'mounted_on', pgdata as string, centre as string, before(4 * 24 * 60)),
  graphFact(4, 'attached_to', centre as string, backend as string, null),
  graphFact(5, 'depends_on', billingSync as string, centre as string, before(30)),
];

/** `graph_overview` for the same picture: 按关系浏览 counts these Facts per relationship type, so the
 *  left column does not say "no relationships yet" beside a centre with five. */
export const GRAPH_OVERVIEW = {
  factCountsByLinkType: [...new Set(GRAPH_FACTS.map((fact) => fact.linkType))]
    .sort()
    .map((linkType) => ({
      linkType,
      count: GRAPH_FACTS.filter((fact) => fact.linkType === linkType).length,
    })),
};

// --- 目标 and 任务 with rows (console batch 11b) ---------------------------------------------------

const GOAL = '6d0e0000-0000-4000-8000-000000000001';

/** One goal per way a row reads: under way, waiting on the reader, out of budget, ended with an
 *  outcome (from a scheduled task), ended and marked as not achieved since, cancelled with
 *  something left behind. */
export function goalRows(owner: string) {
  const steps = { pending: 0, ready: 0, running: 0, waiting: 0, succeeded: 0 };
  const row = (n: number, statement: string, overrides: Record<string, unknown>) => ({
    id: `6d0e0000-0000-4000-8000-00000000000${n}`,
    status: 'running',
    pauseReason: null,
    pausedBy: null,
    pausedByAuthority: null,
    cleanupPending: false,
    outcome: null,
    outcomeBasis: null,
    outcomeDecisionId: null,
    onBehalfOf: owner,
    turnId: '6d0e0000-0000-4000-8000-0000000000f1',
    statement,
    currentRevision: 1,
    budget: { maxTokens: 100_000, maxSteps: 10, maxRevisions: 3, maxWallClockSeconds: 7200 },
    usage: {
      tokens: 41_200,
      tokensCounted: 41_200,
      steps: 4,
      revisions: 0,
      plannerTokens: 0,
      plannerRounds: 0,
    },
    stepCounts: { ...steps, succeeded: 3, running: 1, pending: 1, ...NO_FAILED_STEPS },
    createdAt: before(300),
    updatedAt: before(10 * n),
    confirmedAt: before(290),
    endedAt: null,
    readOnly: false,
    awaitingConfirmation: false,
    refutation: null,
    ...overrides,
  });
  const spent = (tokens: number) => ({
    tokens,
    tokensCounted: tokens,
    steps: 4,
    revisions: 0,
    plannerTokens: 0,
    plannerRounds: 0,
  });
  const ended = { status: 'completed', outcome: 'achieved', endedAt: before(60) };
  const done = { ...steps, succeeded: 3, ...NO_FAILED_STEPS };
  return [
    row(1, '把核心交换机的配置备份好，并核对每台设备的备份文件都能读回来', {}),
    row(2, '写一份 12 月的网络巡检报告，按机房分节', {
      status: 'proposed',
      currentRevision: null,
      confirmedAt: null,
      usage: { ...spent(0), steps: 0 },
      stepCounts: { ...steps, pending: 4, ...NO_FAILED_STEPS },
    }),
    row(3, '清理三台主机上超过 90 天的容器镜像', {
      status: 'paused',
      pauseReason: 'budget_exhausted',
      usage: spent(100_000),
    }),
    row(4, '每天检查备份任务有没有失败', {
      ...ended,
      outcomeBasis: 'verified_by_check',
      usage: spent(22_400),
      stepCounts: done,
      fromTrigger: {
        triggerId: '6d0e0000-0000-4000-8000-0000000000e1',
        triggerName: '每日备份检查',
        triggerRunId: '6d0e0000-0000-4000-8000-0000000000e2',
        chatId: null,
      },
    }),
    row(5, '把测试环境的数据库升级到新的大版本', {
      ...ended,
      outcomeBasis: 'requester',
      stepCounts: done,
      refutation: {
        id: '6d0e0000-0000-4000-8000-0000000000d1',
        cause: 'surfaced_later',
        reason: '回滚快照读不出来',
        givenBy: owner,
        givenAt: before(30),
        withdrawnBy: null,
        withdrawnAt: null,
        withdrawalNote: null,
      },
    }),
    row(6, '合并重复的告警规则', {
      status: 'cancelled',
      cleanupPending: true,
      endedAt: before(60),
    }),
  ];
}

const NO_FAILED_STEPS = { failed: 0, superseded: 0, cancelled: 0, skipped: 0 };

export const REVIEW_TASK = '6e0e0000-0000-4000-8000-000000000001';

/** A goal's review, the step whose report it scored, and a request of no goal still running. */
export function taskRows(owner: string) {
  const row = (n: number, overrides: Record<string, unknown>) => ({
    id: `6e0e0000-0000-4000-8000-00000000000${n}`,
    status: 'completed',
    onBehalfOf: owner,
    workerDefinitionId: '6e0e0000-0000-4000-8000-0000000000d1',
    workerDefinitionVersion: 1,
    tokenBudget: 60_000,
    tokensUsed: 12_800,
    tokensCounted: 12_800,
    cacheReadPermille: 100,
    durationLimitSec: null,
    failureReason: null,
    createdAt: before(30 * n),
    completedAt: before(30 * n - 4),
    failedAt: null,
    cancelledAt: null,
    workerRuns: [],
    turnId: null,
    turn: null,
    objectiveOutcome: null,
    outputSchema: null,
    rejectedOutput: null,
    reworkOf: null,
    observeScope: null,
    purpose: null,
    ...overrides,
  });
  const goalRun = { goalRunId: GOAL, planRevision: 1 };
  return [
    row(1, {
      purpose: 'review',
      goalRun: { ...goalRun, checkKey: 'report-quality', round: 2 },
      input: {
        goal: { statement: '写一份 12 月的网络巡检报告，按机房分节' },
        criteria: [
          { key: 'coverage', description: '每个机房都有一节，覆盖本月所有告警', weight: 3 },
          { key: 'evidence', description: '每条结论都带数据来源', weight: 2 },
          { key: 'clarity', description: '文字简洁，运维同事一遍能看懂', weight: 1 },
        ],
      },
      result: {
        summary: '报告覆盖了三个机房，有一处结论没有给出数据。',
        output: {
          scores: [
            { criterion: 'coverage', score: 4, reason: '三个机房各有一节，告警全部提到。' },
            { criterion: 'evidence', score: 2, reason: '第二节没有写数据来源。' },
            { criterion: 'clarity', score: null, reason: '附录是图片，读不到里面的文字。' },
          ],
          comment: '补上第二节的数据来源后可以提高一档。',
        },
      },
    }),
    row(2, {
      goalRun: { ...goalRun, stepKey: 'write' },
      input: { need: '把三个机房本月的巡检结果写成一份报告' },
      result: { summary: '写好了巡检报告，共三节。' },
    }),
    row(3, {
      status: 'running',
      completedAt: null,
      input: { need: '看看上联链路今天有没有再抖动' },
    }),
  ];
}

// --- 审计 (console batch 9d) ---------------------------------------------------------------------

const auditId = (n: number): string => `7c0a0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const AUDIT_OWNER = auditId(1);
const AUDIT_MEMBER = auditId(2);
const AUDIT_OPERATOR = auditId(3);
const AUDIT_SERVICE = auditId(4);
const AUDIT_REQUEST = auditId(20);
const AUDIT_TASK = auditId(21);

const AUDIT_NAMES: Readonly<Record<string, { readonly kind: string; readonly name: string }>> = {
  [AUDIT_OWNER]: { kind: 'principal', name: '林舟' },
  [AUDIT_MEMBER]: { kind: 'principal', name: '周岚' },
  [AUDIT_OPERATOR]: { kind: 'principal', name: '赵启明' },
  [AUDIT_SERVICE]: { kind: 'principal', name: '夜间巡检' },
  [AUDIT_REQUEST]: { kind: 'actionRequest', name: '重启 web-staging' },
  [AUDIT_TASK]: { kind: 'task', name: '查 web-staging 为什么变慢' },
};

const auditRow = (
  n: number,
  minutes: number,
  actorPrincipalId: string,
  action: string,
  resource: readonly [type: string, id: string],
  actingThrough: string,
  payload: Record<string, unknown> = {},
  actingName: string | null = null,
) => ({
  id: auditId(100 + n),
  actorPrincipalId,
  action,
  resourceType: resource[0],
  resourceId: resource[1],
  payload,
  createdAt: before(minutes),
  actingThrough,
  actingSessionId: null,
  actingName,
});

/** One record for each thing the table tells apart: a transition's status, a Worker, the entry and
 *  admin agents, a service account, a refusal, a call that changed nothing, a hidden value. */
const AUDIT_ROWS = [
  auditRow(
    1,
    4,
    AUDIT_OPERATOR,
    'action_request.approve',
    ['action_request', AUDIT_REQUEST],
    'person',
    {
      event: 'approve',
      resultingStatus: 'approved',
      reason: '变更窗口内',
    },
  ),
  auditRow(
    2,
    5,
    AUDIT_MEMBER,
    'request_action',
    ['action_request', AUDIT_REQUEST],
    'worker_handle',
    {
      params: { container: 'web-staging' },
      redactedValues: 1,
    },
    '巡检',
  ),
  auditRow(3, 21, AUDIT_MEMBER, 'assert_fact', ['fact', auditId(30)], 'entry_agent'),
  auditRow(4, 48, AUDIT_OWNER, 'set_principal_role', ['principal', AUDIT_OPERATOR], 'person', {
    role: 'operator',
  }),
  auditRow(
    5,
    60,
    AUDIT_MEMBER,
    'grant_capability',
    ['principal', AUDIT_MEMBER],
    'admin_agent_session',
    {
      outcome: 'refused',
      refusal: { code: 'forbidden', status: 403, reason: 'not_in_scope' },
    },
  ),
  auditRow(6, 150, AUDIT_SERVICE, 'cancel_task', ['task', AUDIT_TASK], 'service_handle'),
  auditRow(7, 1500, AUDIT_OWNER, 'set_policy', ['policy', auditId(31)], 'person', {
    unchanged: true,
  }),
];

/** The stack's own first screen of audit records is not the same on two runs: rows written in one
 *  transaction tie on time, and the names in them are minted per run. */
export async function standInAudit(page: Page): Promise<void> {
  await standIn(page, 'audit_query', { items: AUDIT_ROWS });
  await standInFor(page, 'resolve_refs', ({ ids }) => ({
    items: (ids as readonly string[]).flatMap((id) => {
      const named = AUDIT_NAMES[id];
      return named ? [{ id, ...named }] : [];
    }),
  }));
  await standIn(page, 'get_action', {
    id: AUDIT_REQUEST,
    status: 'executed',
    gatekeeperId: BILLING,
    actionKindTag: 'docker.container_restart',
    resourceScope: 'web-staging',
    blastRadius: 'medium',
    awaitDecision: true,
    params: { container: 'web-staging' },
    onBehalfOf: AUDIT_MEMBER,
    actorRuntime: 'worker',
    policyDecision: 'require_approval',
    requestedAt: before(5),
    executingAt: before(4),
    executedAt: before(3),
    failedAt: null,
    failureKind: null,
    requesterCanApprove: false,
    parentWorkerRunId: null,
    approvalDecisionId: auditId(40),
    decidedBy: AUDIT_OPERATOR,
    decidedAt: before(4),
    decisionReason: '变更窗口内',
  });
}

// --- 平台审计 (console batch 10c) ------------------------------------------------------------------

const PLATFORM_ADMIN = auditId(5);
const PLATFORM_MEMBER = auditId(6);
const PLATFORM_WORKSPACE = auditId(7);

const platformRow = (
  n: number,
  minutes: number,
  action: string,
  resource: readonly [type: string, id: string],
  actingThrough: string | null,
  payload: Record<string, unknown> = {},
  actor: string | null = PLATFORM_ADMIN,
) => ({
  id: auditId(200 + n),
  action,
  actorUserId: actor,
  actorLogin: actor === null ? null : 'linzhou',
  resourceType: resource[0],
  resourceId: resource[1],
  payload,
  createdAt: before(minutes),
  actingThrough,
  actingSessionId: null,
});

/** A person's change, one the admin agent was refused, one that changed nothing, the platform's
 *  own, and a purge run on the host by nobody who signed. */
const PLATFORM_AUDIT_ROWS = [
  platformRow(1, 4, 'create_user', ['user', PLATFORM_MEMBER], 'person', { login: 'zhoulan' }),
  platformRow(2, 9, 'add_membership', ['user', PLATFORM_MEMBER], 'person', {
    workspaceId: PLATFORM_WORKSPACE,
    role: 'member',
  }),
  platformRow(3, 40, 'set_user_status', ['user', PLATFORM_MEMBER], 'admin_agent_session', {
    outcome: 'refused',
    refusal: { code: 'forbidden', status: 403 },
  }),
  platformRow(4, 65, 'set_membership_role', ['user', PLATFORM_MEMBER], 'person', {
    unchanged: true,
  }),
  platformRow(5, 200, 'workspace.created', ['workspace', PLATFORM_WORKSPACE], 'system'),
  platformRow(
    6,
    1500,
    'platform.workspace_purged',
    ['workspace', auditId(8)],
    null,
    { attributedActor: false },
    null,
  ),
];

/** The same as `standInAudit`, for the platform's own stream and the user directory its names and
 *  filters come from. */
export async function standInPlatformAudit(page: Page): Promise<void> {
  const user = (id: string, login: string, displayName: string) => ({
    id,
    login,
    displayName,
    platformRole: id === PLATFORM_ADMIN ? 'admin' : 'user',
    status: 'active',
    hasPassword: true,
    mustChangePassword: false,
    dailyCallLimit: null,
    monthlyTokenBudget: null,
    lastLoginAt: null,
    createdAt: before(9 * 24 * 60),
    memberships: [],
  });
  await standIn(page, 'platform_audit_query', { items: PLATFORM_AUDIT_ROWS });
  await standIn(page, 'list_users', {
    items: [user(PLATFORM_ADMIN, 'linzhou', '林舟'), user(PLATFORM_MEMBER, 'zhoulan', '周岚')],
  });
}

// --- 平台 · 概览 ------------------------------------------------------------------------------------

const platformChange = (n: number, minutes: number, action: string, resourceType: string) => ({
  id: auditId(200 + n),
  action,
  actorUserId: PLATFORM_ADMIN,
  actorLogin: 'platform-admin',
  resourceType,
  resourceId: null,
  payload: {},
  createdAt: before(minutes),
  actingThrough: 'person',
  actingSessionId: null,
});
const PLATFORM_CHANGES = [
  platformChange(1, 5, 'issue_llm_admin_token', 'llm_admin_token'),
  platformChange(2, 20, 'user.password_changed', 'user'),
];

/** The newest row of 最近平台改动 shows at the bottom of 概览's first screen, and which one that is
 *  ties as in `standInAudit`: the two records of one model management token are written in one
 *  transaction. Only those rows are made up; the rest of the kernel's answer is its own. */
export async function standInRecentPlatformChanges(page: Page): Promise<void> {
  const contract = getCapability('platform_overview')?.resultSchema;
  if (!contract) throw new Error('no result contract for platform_overview');
  await page.route('**/api/cap/platform_overview', async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const { result } = (await response.json()) as { result: Record<string, unknown> };
    await route.fulfill({
      response,
      json: { ok: true, result: contract.parse({ ...result, recentAudit: PLATFORM_CHANGES }) },
    });
  });
}
