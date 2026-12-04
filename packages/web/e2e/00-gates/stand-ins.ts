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
const ORDERS_EU = '6a0e0000-0000-4000-8000-0000000000a1';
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

// --- 待我审批 · 连接申请 --------------------------------------------------------------------------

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
