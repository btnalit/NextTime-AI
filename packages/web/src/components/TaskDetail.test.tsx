// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../hooks/usePermissions.js';
import { type CapabilityCaller, SILENT_PUSH_SOURCE } from '../lib/clients.js';
import { HttpError } from '../lib/http-client.js';
import type { TaskSummary } from '../lib/tasks.js';
import { TaskDetail } from './TaskDetail.js';

afterEach(cleanup);

function task(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: 'task-1',
    status: 'running',
    onBehalfOf: 'p-1',
    workerDefinitionId: 'wd-1',
    workerDefinitionVersion: 2,
    input: { need: 'restart web' },
    result: null,
    tokenBudget: 1000,
    tokensUsed: 900,
    tokensCounted: 900,
    cacheReadPermille: 100,
    durationLimitSec: 60,
    failureReason: null,
    createdAt: '2026-09-03T00:00:00.000Z',
    completedAt: null,
    failedAt: null,
    cancelledAt: null,
    workerRuns: [
      {
        id: 'run-1',
        status: 'running',
        containerId: null,
        depth: 0,
        attempt: 1,
        startedAt: '2026-09-03T00:00:00.000Z',
        terminatedAt: null,
      },
    ],
    ...overrides,
  };
}

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller {
  return {
    call: vi.fn(async (name: string, params?: unknown) => {
      // Legacy 155: every detail with a run reads its Worker's tool calls — none unless scripted.
      const handler =
        handlers[name] ??
        (name === 'get_task_tool_calls' ? () => ({ taskId: 'task-1', items: [] }) : undefined);
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

function renderDetail(
  overrides: Partial<TaskSummary> = {},
  http: CapabilityCaller = scriptedHttp({ list_action_requests: () => ({ items: [] }) }),
  onCancel = vi.fn(async () => undefined),
) {
  const onOpenApproval = vi.fn();
  render(
    <PermissionsProvider>
      <TaskDetail
        task={task(overrides)}
        definitionName="Restarter"
        http={http}
        pushes={SILENT_PUSH_SOURCE}
        principalNames={new Map([['p-1', 'Alice']])}
        onOpenApproval={onOpenApproval}
        onCancel={onCancel}
        canCancel
      />
    </PermissionsProvider>,
  );
  return { onCancel, onOpenApproval };
}

/** TaskDetail.test.tsx (C22, console-completion-plan §2b; S6-A B3 / B4 / C28 / §5.5). */
describe('TaskDetail', () => {
  it('shows the need with characters nobody can see written out, its line breaks kept (legacy 428)', async () => {
    renderDetail({ input: { need: 'restart\u200bweb\nthen\u200bcheck\nand report' } });
    // UX on #1984: the title has said the first line; below it is what the title left out.
    expect((await screen.findByTestId('task-subject')).textContent).toBe(
      'then\\u{200B}check\nand report',
    );
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('restart\\u{200B}web');
  });

  it('says the whole need under a title that had to cut its first line, and nothing under one that said it all', () => {
    const long = `restart ${'web '.repeat(30)}`.trim();
    renderDetail({ input: { need: long } });
    expect(screen.getByRole('heading', { level: 2 }).textContent).toMatch(/…$/);
    expect(screen.getByTestId('task-subject').textContent).toBe(long);
    cleanup();
    renderDetail({ input: { need: 'restart web' } });
    expect(screen.queryByTestId('task-subject')).toBeNull();
  });

  it('UX on #1984: what the Worker did comes after the result and before 概览', async () => {
    const http = scriptedHttp({
      list_action_requests: () => ({ items: [] }),
      get_task_tool_calls: () => ({ taskId: 'task-1', items: [] }),
    });
    renderDetail({ status: 'completed', result: { summary: 'done' } }, http);
    const calls = await screen.findByTestId('task-tool-calls');
    const precedes = (a: Element, b: Element) =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    expect(precedes(screen.getByTestId('task-result'), calls)).toBe(true);
    expect(precedes(calls, screen.getByText('概览'))).toBe(true);
  });

  it('renders the definition and on-behalf-of as named chips, the budget bar, and the provenance links', () => {
    renderDetail();
    const definition = screen.getByTestId('task-definition');
    expect(definition.textContent).toContain('Restarter v2');
    expect(definition.getAttribute('data-ref-id')).toBe('wd-1');
    expect(screen.getByTestId('task-on-behalf-of').textContent).toContain('Alice');
    expect(document.querySelector('.quota-bar-warn')).toBeTruthy();
    expect(screen.getByTestId('task-provenance-link').getAttribute('href')).toBe(
      '#/govern/audit?resourceType=task&resourceId=task-1',
    );
    expect(screen.getByTestId('worker-run-provenance-link').getAttribute('href')).toBe(
      '#/govern/audit?resourceType=worker_run&resourceId=run-1',
    );
    expect(screen.getByText('restart web')).toBeTruthy();
    // #1411 UX P3: the limit reads in the console's language like the elapsed time beside it.
    expect(screen.getByText('/ 上限 60 秒')).toBeTruthy();
  });

  it('judges the budget on what the Task counted against it and names the full amount beside it when they differ (legacy 967 stage 2)', () => {
    renderDetail({ tokensUsed: 9000, tokensCounted: 900 });
    const row = screen.getByTestId('task-tokens');
    expect(row.textContent).toContain('900 / 1,000');
    expect(screen.getByTestId('task-tokens-in-full').textContent).toBe(
      '实际用量 9,000；缓存重读按 10% 计入预算',
    );
    // 90% of the budget counted: the bar warns, though 9,000 is far past the budget in full.
    const bar = row.querySelector('.quota-bar-warn > span') as HTMLElement | null;
    expect(bar?.style.width).toBe('90%');
    cleanup();
    // The same amount both ways: one number.
    renderDetail();
    expect(screen.getByTestId('task-tokens').textContent).toContain('900 / 1,000');
    expect(screen.queryByTestId('task-tokens-in-full')).toBeNull();
    cleanup();
    // Without a budget nothing is judged: what the Task used, in full.
    renderDetail({ tokenBudget: null, tokensUsed: 9000, tokensCounted: 900 });
    expect(screen.getByTestId('task-tokens').textContent).toContain('9,000 已用');
    expect(screen.queryByTestId('task-tokens-in-full')).toBeNull();
  });

  it('offers Cancel only while the transition table allows it; Cancel opens a confirm anchored to itself (S8 W1-A7), which calls onCancel with the task', async () => {
    const { onCancel } = renderDetail();
    fireEvent.click(screen.getByTestId('task-cancel'));
    const confirm = await screen.findByTestId('task-cancel-confirm');
    expect(onCancel).not.toHaveBeenCalled();
    expect(within(confirm).getByTestId('confirm-target').textContent).toBe('Restarter');
    // S8 W4 i18n baseline fix: the impact lines now go through `t()` (default zh-CN here), no
    // more always-glued zh/en text. Split into three assertions (rather than one literal
    // CJK-immediately-followed-by-Latin string) so this reads as a rendered-content check, not
    // UI copy the i18n guard would otherwise flag.
    const impactText = within(confirm).getByTestId('confirm-impact').textContent;
    expect(impactText).toContain('运行中的');
    expect(impactText).toContain('WorkerRun');
    expect(impactText).toContain('1');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(onCancel).toHaveBeenCalledWith(expect.objectContaining({ id: 'task-1' })),
    );
    cleanup();
    renderDetail({ status: 'completed', completedAt: '2026-09-03T00:02:00.000Z' });
    expect(screen.queryByTestId('task-cancel')).toBeNull();
    expect(screen.getByText(/结束/)).toBeTruthy();
  });

  it('renders the S2.9 result contract summary and counts, raw JSON otherwise', () => {
    renderDetail({
      status: 'completed',
      result: {
        summary: 'Restarted web-1.',
        findings: ['it was slow'],
        factIds: ['f-1'],
        factsRejected: [],
        artifacts: [],
      },
    });
    expect(screen.getByText('Restarted web-1.')).toBeTruthy();
    expect(screen.getByText('it was slow')).toBeTruthy();
    expect(screen.getByTestId('task-result-counts').textContent).toBe('1 条事实写进图谱');
    expect(screen.queryByTestId('task-facts-refused')).toBeNull();
    cleanup();
    renderDetail({ status: 'completed', result: { raw: true } });
    expect(document.querySelector('.code-block')?.textContent).toContain('"raw": true');
  });

  it('says which facts of the report are not in the graph, by why, and what would have them written (legacy 1186)', () => {
    const undeclared = { reason: 'assert_fact_not_declared', detail: 'kernel words' };
    renderDetail({
      status: 'completed',
      result: {
        summary: 'looked',
        factIds: [],
        factsRejected: [
          { index: 0, linkType: 'runs_on', ...undeclared },
          { index: 1, linkType: 'mentions', ...undeclared },
          { index: 2, linkType: 'runs_on', ...undeclared },
        ],
      },
    });
    expect(screen.queryByTestId('task-result-counts')).toBeNull();
    const refused = screen.getByTestId('task-facts-refused');
    expect(refused.querySelector('summary')?.textContent).toBe('3 条事实没有写进图谱');
    expect(refused.querySelector('summary .icon-chevron')).toBeTruthy();
    const reasons = () =>
      within(screen.getByTestId('task-facts-refused'))
        .getAllByTestId('task-facts-refused-reason')
        .map((line) => {
          const [named = '', ...why] = (line.textContent ?? '').split('：');
          return [`：${why.join('：')}`, named];
        });
    expect(reasons()).toEqual([
      [
        '：这个 Worker 的能力清单里没有「断言事实」，所以它报告的事实不写进图谱。要写，就在步骤或 Worker 定义的能力里加上「断言事实」。',
        expect.stringMatching(/^runs_on（2 条）、mentions$/),
      ],
    ]);
    cleanup();

    // Some written, the others refused for reasons of their own; a code this console does not know
    // is not shown.
    renderDetail({
      status: 'completed',
      result: {
        summary: 'looked',
        factIds: ['f-1', 'f-2'],
        factsRejected: [
          { index: 0, linkType: 'made_up', reason: 'undeclared_link_type' },
          { index: 2, linkType: 'runs_on', reason: 'domain_range_violation' },
          { index: 3, linkType: 'guards', reason: 'meta_ontology_type' },
          { index: 4, linkType: 'mentions', reason: 'object_not_found' },
          { index: 5, linkType: 'later', reason: 'a_newer_reason' },
        ],
      },
    });
    expect(screen.getByTestId('task-result-counts').textContent).toBe('2 条事实写进图谱');
    expect(reasons()).toEqual([
      ['：工作区的本体里没有这种关系。', 'made_up'],
      ['：工作区的本体里，这种关系连接的不是这两类对象。', 'runs_on'],
      ['：它指向平台自己的记录，Worker 不能写。', 'guards'],
      ['：它指向的对象不存在。', 'mentions'],
      ['：平台没有接受。', 'later'],
    ]);
  });

  it('counts only what came with the result, and nothing when nothing did', () => {
    renderDetail({ status: 'completed', result: { summary: 'done' } });
    expect(screen.queryByTestId('task-result-counts')).toBeNull();
    cleanup();
    renderDetail({
      status: 'completed',
      result: { summary: 'done', evidence: [{}, {}], proposedOperations: [{}], proposedSkill: {} },
    });
    expect(screen.getByTestId('task-result-counts').textContent).toBe(
      '2 条证据 · 1 个提议的操作 · 1 个提议的技能',
    );
  });

  it('shows the output a goal step asked for: short fields by name with what the step said they are, a report as a document', async () => {
    // A plan's own words for a field run to a sentence: as the row's label they left its value no
    // width (UX P2 on #1984).
    const says = '这份巡检报告的标题，写清楚是哪一个月、哪几个机房，给值班的人一眼看懂用';
    renderDetail({
      status: 'completed',
      outputSchema: {
        type: 'object',
        properties: { title: { type: 'string', description: says } },
      },
      result: {
        summary: 'written',
        output: { title: '巡检报告', hosts: 3, ok: true, report: '## 一\n\n**正常**\n\n## 二' },
      },
    });
    const output = screen.getByTestId('task-output');
    const short = within(output).getByTestId('task-output-short');
    expect([...short.querySelectorAll('dt')].map((item) => item.textContent)).toEqual([
      'title',
      'hosts',
      'ok',
    ]);
    expect([...short.querySelectorAll('dd')].map((item) => item.textContent)).toEqual([
      `巡检报告${says}`,
      '3',
      '是',
    ]);
    expect(await within(output).findByRole('heading', { name: '一' })).toBeTruthy();
  });

  it('masks a field of the output that is named like a secret', () => {
    const field = 'password';
    renderDetail({
      status: 'completed',
      result: { summary: 'done', output: { [field]: 'plain-value' } },
    });
    expect(screen.getByTestId('task-output').textContent).not.toContain('plain-value');
  });

  describe('a goal’s Task (C-038; console batches 11b, 11d)', () => {
    const goalRun = { goalRunId: 'goal-1', planRevision: 1 };
    const review = {
      status: 'completed',
      purpose: 'review',
      input: {
        goal: { statement: '写巡检报告' },
        criteria: [
          { key: 'coverage', description: '每个机房都有一节', weight: 3 },
          { key: 'clarity', description: '一遍能看懂', weight: 1 },
        ],
      },
      result: {
        summary: 'scored',
        output: {
          scores: [
            { criterion: 'coverage', score: 4, reason: '三节都在' },
            { criterion: 'clarity', score: null, reason: '附录是图片' },
          ],
          comment: '补上来源',
        },
      },
    } as const;

    it('a review lists each criterion with its score and reason, and leads to its check of the goal’s 验收', () => {
      renderDetail({ ...review, goalRun: { ...goalRun, checkKey: 'quality', round: 2 } });
      const lines = screen.getAllByTestId('task-review-line');
      expect(lines.map((line) => line.textContent)).toEqual([
        '每个机房都有一节打分 4 / 4权重 3 · 三节都在',
        '一遍能看懂判断不了权重 1 · 附录是图片',
      ]);
      expect(screen.getByTestId('task-review-comment').textContent).toBe('总评：补上来源');
      expect(screen.getByTestId('task-review-acceptance-link').getAttribute('href')).toBe(
        '#/work/goals/goal-1?section=acceptance&round=2&check=quality',
      );
      // Whether it passed is the goal's to say, and the scores are not shown twice.
      expect(screen.getByTestId('task-result').textContent).not.toMatch(/通过/);
      expect(screen.queryByTestId('task-output')).toBeNull();
    });

    it('without a goal reference (none, or one this reader may not read) there is no link and no word of one', () => {
      renderDetail(review);
      expect(screen.getAllByTestId('task-review-line')).toHaveLength(2);
      expect(screen.queryByTestId('task-review-acceptance-link')).toBeNull();
      expect(screen.queryByTestId('task-goal-link')).toBeNull();
      expect(screen.getByTestId('task-detail').textContent).not.toMatch(/看不到|无权|打开目标/);
    });

    it('a review whose output is not one reads like any other result', () => {
      renderDetail({ ...review, result: { summary: 'odd', output: { scores: 'none' } } });
      expect(screen.queryByTestId('task-review-scores')).toBeNull();
      expect(screen.getByTestId('task-output').textContent).toContain('none');
    });

    it('a step’s Task names the step and opens the goal', () => {
      renderDetail({ goalRun: { ...goalRun, stepKey: 'write' } });
      expect(screen.getByTestId('task-goal-link').getAttribute('href')).toBe('#/work/goals/goal-1');
      const step = 'write';
      expect(screen.getByTestId('task-detail').textContent).toContain(`目标的步骤 ${step}`);
    });

    it('a planning round folds the proposal it handed back', () => {
      renderDetail({
        status: 'completed',
        purpose: 'planning',
        input: { goal: { statement: '写巡检报告' } },
        result: { summary: 'split it', output: { verdict: 'revise' } },
      });
      const output = screen.getByTestId('task-output') as HTMLDetailsElement;
      expect(output.tagName).toBe('DETAILS');
      expect(output.open).toBe(false);
    });
  });

  it('legacy 420: says what [redacted] stands for in a result the kernel read out masked', () => {
    renderDetail({
      status: 'completed',
      result: {
        summary: 'Restarted web-1 with PGPASSWORD=[redacted].',
        findings: [],
        evidence: [],
        artifacts: [],
      },
    });
    expect(screen.getByTestId('task-result-redacted').textContent).toContain(
      '[redacted] 处的内容看起来像密码',
    );
    cleanup();
    renderDetail({
      status: 'completed',
      result: {
        summary: 'Restarted web-1.',
        findings: [],
        evidence: [],
        artifacts: [],
      },
    });
    expect(screen.queryByTestId('task-result-redacted')).toBeNull();
  });

  it('renders artifacts: inlined content when present, an explicit "not retrievable" message otherwise (S8 W5-A, leftover 74)', () => {
    renderDetail({
      status: 'completed',
      result: {
        summary: 'ok',
        findings: [],
        evidence: [],
        artifacts: [
          { path: '/workspace/report.md', description: 'inventory', content: '# Report\nok' },
          { path: '/workspace/legacy.txt' },
        ],
      },
    });
    const rows = screen.getAllByTestId('task-artifact-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('/workspace/report.md');
    expect(rows[0]?.textContent).toContain('inventory');
    expect(rows[0]?.textContent).toContain('# Report');
    expect(rows[1]?.textContent).toContain('/workspace/legacy.txt');
    expect(rows[1]?.textContent).toMatch(/not retrievable|无法再读取/);
  });

  it('lists linked approvals from list_action_requests{taskId}, opening one via onOpenApproval; shows the failure reason', async () => {
    const http = scriptedHttp({
      list_action_requests: (params) => {
        expect(params).toEqual({ taskId: 'task-1', limit: 20 });
        return {
          items: [
            {
              id: 'ar-1',
              status: 'rejected',
              gatekeeperId: 'gk-1',
              actionKindTag: 'docker.container_restart',
              resourceScope: 'web-1',
              blastRadius: 'high',
              awaitDecision: true,
              params: {},
              requestedAt: '2026-09-03T00:00:00.000Z',
              decidedBy: 'p-1',
              decisionReason: 'not now',
            },
          ],
        };
      },
    });
    const { onOpenApproval } = renderDetail({ failureReason: 'spawn_lost' }, http);
    const row = await screen.findByTestId('linked-approval-row');
    expect(row.textContent).toContain('docker container restart');
    expect(row.textContent).toContain('not now');
    expect(within(row).getByText('Alice')).toBeTruthy();
    fireEvent.click(row);
    expect(onOpenApproval).toHaveBeenCalledWith('ar-1');
    // Legacy 324: the reason reads as a label and a sentence, never the raw code.
    const reason = screen.getByTestId('task-detail-failure-reason');
    expect(reason.textContent).toContain('排队后没有启动');
    expect(reason.textContent).toContain('不会自动重试');
    expect(reason.textContent).not.toContain('spawn_lost');
  });

  it('a thrown onCancel keeps the confirm open with its own inline error (data-error-code)', async () => {
    const onCancel = vi.fn(async () => {
      throw new HttpError('capability_error', 'already finished', 'illegal_transition');
    });
    renderDetail({}, scriptedHttp({ list_action_requests: () => ({ items: [] }) }), onCancel);
    fireEvent.click(screen.getByTestId('task-cancel'));
    const confirm = await screen.findByTestId('task-cancel-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    const error = await within(confirm).findByTestId('confirm-error');
    expect(error.getAttribute('data-error-code')).toBe('illegal_transition');
    expect(screen.getByTestId('task-cancel-confirm')).toBeTruthy();
  });

  it('no definition name renders the grey bare-id fallback chip, never a blank', () => {
    render(
      <PermissionsProvider>
        <TaskDetail
          task={task()}
          definitionName={undefined}
          http={scriptedHttp({ list_action_requests: () => ({ items: [] }) })}
          pushes={SILENT_PUSH_SOURCE}
          onOpenApproval={vi.fn()}
          onCancel={vi.fn(async () => undefined)}
        />
      </PermissionsProvider>,
    );
    // console redesign P3-4 part B: `task-definition` is now a `kit/ref-chip`, not the legacy
    // `ui/RefChip` (whose bare state carried a `ref-chip-bare` class) — its own degrade state
    // instead carries a `<testId>-fallback` inner node (kit/ref-chip.tsx).
    const chip = screen.getByTestId('task-definition');
    expect(within(chip).getByTestId('task-definition-fallback')).toBeTruthy();
  });

  describe('attribution (S10 E1 结果归因)', () => {
    it('a Task of which nothing is recorded says 未记录 once, never a guessed value', () => {
      renderDetail();
      const section = screen.getByTestId('task-attribution');
      expect(within(section).getAllByText('未记录')).toHaveLength(1);
      expect(section.querySelector('dl')).toBeNull();
      expect(within(screen.getByTestId('worker-run-skills')).getByText('未记录')).toBeTruthy();
    });

    it('is not there on a round of the platform’s planner or reviewer, which no Turn delegates', () => {
      for (const purpose of ['planning', 'review'] as const) {
        renderDetail({ purpose });
        expect(screen.queryByTestId('task-attribution')).toBeNull();
        cleanup();
      }
    });

    it('shows Skill versions, the Turn, the claimed Procedure and both outcomes with who gave them', () => {
      renderDetail({
        turnId: 'turn-1',
        objectiveOutcome: {
          basis: 'agent_reported',
          outcome: 'achieved',
          givenBy: 'p-1',
          givenAt: '2026-09-03T00:01:00.000Z',
          revision: 2,
          previousOutcome: 'not_achieved',
        },
        turn: {
          id: 'turn-1',
          chatId: 'chat-1',
          startedBy: 'p-1',
          status: 'completed',
          startedAt: '2026-09-03T00:00:00.000Z',
          endedAt: '2026-09-03T00:02:00.000Z',
          procedure: {
            procedureId: 'proc-1',
            version: 3,
            name: 'diagnose-flow',
            basis: 'claimed',
            claimedAt: '2026-09-03T00:00:10.000Z',
          },
          outcome: null,
          usedAttachments: [],
        },
        workerRuns: [
          {
            id: 'run-1',
            status: 'terminated',
            containerId: null,
            depth: 1,
            attempt: 1,
            startedAt: '2026-09-03T00:00:00.000Z',
            terminatedAt: '2026-09-03T00:01:00.000Z',
            skills: [
              ...(
                [
                  ['diagnose', 'in_prompt', false],
                  ['triage', 'not_read', true],
                  ['collect', 'read', false],
                  ['report', 'unknown', false],
                ] as const
              ).map(([name, text, overPromptLimit]) => ({
                skillId: `sk-${name}`,
                version: 2,
                name,
                text,
                overPromptLimit,
              })),
            ],
          },
        ],
      });
      const section = screen.getByTestId('task-attribution');
      expect(within(section).getByText('达成')).toBeTruthy();
      expect(within(section).getByText(/已更正，原为 未达成/)).toBeTruthy();
      // An agent's verify-step report reads as the agent's, acting for Alice — not Alice's own call.
      const taskOutcome = within(section).getByTestId('outcome-value');
      expect(taskOutcome.getAttribute('data-basis')).toBe('agent_reported');
      expect(taskOutcome.textContent).toContain('agent 校验步骤上报（代表 Alice）');
      // S11 W1a: the agent's own report is shown, and said not to count toward attainment.
      const proxyNote = within(taskOutcome).getByTestId('outcome-proxy-note').textContent;
      expect(proxyNote).toContain('代理指标，不计入达成率');
      expect(proxyNote).toContain('达成率只算请求人的确认和平台验收检查');
      expect(within(section).getByText('diagnose-flow v3')).toBeTruthy();
      expect(within(section).getByText('agent 自报')).toBeTruthy();
      expect(screen.getByTestId('task-turn-link').getAttribute('href')).toBe('#/work/chats/chat-1');
      // The Turn's own outcome: nobody marked it yet.
      expect(within(section).getAllByText('未记录')).toHaveLength(1);
      expect(screen.getByTestId('worker-run-skills').textContent).toBe(
        'diagnose v2（正文已放进系统提示）、triage v2（系统提示里放不下；没读正文）、collect v2（读过正文）、report v2（无法确定读没读正文）',
      );
    });

    it('legacy 1238: while a run goes on, that nobody knows yet whether a text was read is not said', () => {
      const load = { version: 2, text: 'unknown' as const };
      renderDetail({
        workerRuns: [
          {
            id: 'run-1',
            status: 'running',
            containerId: null,
            depth: 1,
            attempt: 1,
            startedAt: '2026-09-03T00:00:00.000Z',
            terminatedAt: null,
            skills: [
              { ...load, skillId: 'sk-1', name: 'report', overPromptLimit: false },
              { ...load, skillId: 'sk-2', name: 'triage', overPromptLimit: true },
            ],
          },
        ],
      });
      expect(screen.getByTestId('worker-run-skills').textContent).toBe(
        'report v2、triage v2（系统提示里放不下）',
      );
    });

    it("the Turn's outcome reads as the requester's own judgement", () => {
      renderDetail({
        turnId: 'turn-1',
        turn: {
          id: 'turn-1',
          chatId: 'chat-1',
          startedBy: 'p-1',
          status: 'completed',
          startedAt: '2026-09-03T00:00:00.000Z',
          endedAt: '2026-09-03T00:02:00.000Z',
          procedure: null,
          outcome: {
            basis: 'requester',
            outcome: 'not_achieved',
            givenBy: 'p-1',
            givenAt: '2026-09-03T00:03:00.000Z',
            revision: 1,
            previousOutcome: null,
          },
          usedAttachments: [],
        },
      });
      const values = screen.getAllByTestId('outcome-value');
      expect(values).toHaveLength(1);
      expect(values[0]?.getAttribute('data-basis')).toBe('requester');
      expect(values[0]?.textContent).toContain('请求人 Alice 判定');
      expect(screen.queryByTestId('outcome-proxy-note')).toBeNull();
    });

    it('a run that loaded no Skill reads 无, not 未记录; a Turn in an invisible chat says so', () => {
      renderDetail({
        turnId: 'turn-9',
        turn: null,
        workerRuns: [
          {
            id: 'run-1',
            status: 'running',
            containerId: null,
            depth: 0,
            attempt: 1,
            startedAt: '2026-09-03T00:00:00.000Z',
            terminatedAt: null,
            skills: [],
          },
        ],
      });
      expect(screen.getByTestId('worker-run-skills').textContent).toBe('无');
      expect(screen.getByText(/所在对话对你不可见/)).toBeTruthy();
    });
  });
  describe('运行环境 (S11 W1a)', () => {
    const IMAGE_ID = `sha256:${'a'.repeat(64)}`;
    const PROMPT_DIGEST = 'b'.repeat(64);
    const ENV_DIGEST = `v1:${'c'.repeat(64)}`;
    const environment = {
      definition: { id: 'wd-1', version: 2 },
      model: 'anthropic/model-a',
      image: null,
      systemPromptDigest: PROMPT_DIGEST,
      kernelVersion: 'v0.50.0 (abc1234)',
      runtime: {
        imageRef: 'nexttime-ai-worker-runtime',
        imageId: IMAGE_ID,
        piVersion: '1.2.3',
        platformExtensionVersion: '0.50.0',
        builtFrom: 'v0.50.0 (abc1234)',
        modelsConfigDigest: null,
      },
      environmentDigest: ENV_DIGEST,
    };
    const run = {
      id: 'run-1',
      status: 'terminated',
      containerId: null,
      depth: 1,
      attempt: 1,
      startedAt: '2026-09-03T00:00:00.000Z',
      terminatedAt: '2026-09-03T00:01:00.000Z',
    };

    it('shows what a run ran with: the definition version, model, platform version, image and digests, never the prompt', () => {
      renderDetail({ workerRuns: [{ ...run, environment }] });
      const block = screen.getByTestId('run-environment');
      expect(block.textContent).toContain('Restarter v2');
      expect(block.textContent).toContain('anthropic/model-a');
      expect(block.textContent).toContain('v0.50.0 (abc1234)');
      expect(within(block).getByTestId('run-environment-image').textContent).toBe(
        `sha256:${'a'.repeat(12)}pi 1.2.3`,
      );
      expect(within(block).getByText('b'.repeat(12)).getAttribute('title')).toBe(PROMPT_DIGEST);
      expect(within(block).getByTestId('run-environment-digest').textContent).toBe(
        `v1:${'c'.repeat(12)}`,
      );
      // The digests are for telling runs apart: folded, the rest is in view.
      const advanced = within(block).getByTestId('run-environment-advanced') as HTMLDetailsElement;
      expect(advanced.open).toBe(false);
      expect(within(advanced).queryByTestId('run-environment-digest')).toBeTruthy();
      expect(advanced.textContent).not.toContain('anthropic/model-a');
      // One run: no per-run heading, nothing to compare.
      expect(block.textContent).not.toContain('次尝试');
      expect(screen.queryByTestId('run-environment-summary')).toBeNull();
    });

    it('a run that named no model reads 运行时默认; a run that never started reads 未上报 and has no fingerprint', () => {
      renderDetail({
        workerRuns: [
          {
            ...run,
            environment: { ...environment, model: null, runtime: null, environmentDigest: null },
          },
        ],
      });
      const block = screen.getByTestId('run-environment');
      expect(
        within(block).getByText('平台模型配置里的默认模型（Worker 定义和请求人都没指定）'),
      ).toBeTruthy();
      expect(within(block).getByTestId('run-environment-image').textContent).toMatch(/^未上报/);
      expect(within(block).getByTestId('run-environment-digest').textContent).toMatch(/^无法确定/);
    });

    it('a run from before the platform recorded it reads 未记录; a retry gets its own block', () => {
      renderDetail({
        workerRuns: [
          { ...run, environment: null },
          { ...run, id: 'run-2', attempt: 2, environment },
        ],
      });
      const blocks = screen.getAllByTestId('run-environment');
      expect(blocks).toHaveLength(2);
      expect(blocks[0]?.textContent).toContain('运行 run-1 · 第 1 次尝试');
      expect(
        within(blocks[0] as HTMLElement).getByTestId('run-environment-not-recorded'),
      ).toBeTruthy();
      expect(blocks[1]?.textContent).toContain('第 2 次尝试');
      expect(blocks[1]?.textContent).toContain('anthropic/model-a');
      expect(screen.getByTestId('run-environment-summary').textContent).toMatch(
        /^第 1 次尝试没有指纹，无法比较。环境指纹相同，说明/,
      );
    });

    it('several runs say which ran in the same environment', () => {
      const other = { ...environment, environmentDigest: `v1:${'d'.repeat(64)}` };
      renderDetail({
        workerRuns: [
          { ...run, environment },
          { ...run, id: 'run-2', attempt: 2, environment },
          { ...run, id: 'run-3', attempt: 3, environment: other },
        ],
      });
      expect(screen.getByTestId('run-environment-summary').textContent).toMatch(
        /^第 1、2 次尝试的环境指纹相同；第 3 次尝试与其他几次不同。/,
      );
      cleanup();
      renderDetail({
        workerRuns: [
          { ...run, environment },
          { ...run, id: 'run-2', attempt: 2, environment },
        ],
      });
      expect(screen.getByTestId('run-environment-summary').textContent).toMatch(
        /^这 2 次运行的环境指纹相同。/,
      );
    });
  });

  it('an attempt of a goal step shows its output contract, its last refused report and the attempt it redoes (S11 GO5d-1)', async () => {
    renderDetail({
      status: 'running',
      outputSchema: {
        type: 'object',
        properties: { hosts: { type: 'array', items: { type: 'string' } } },
        required: ['hosts'],
      },
      rejectedOutput: {
        output: { hosts: 'web-1', password: 'should-not-show' },
        problems: [{ path: 'output.hosts', message: 'expected array, got string' }],
        problemCount: 1,
        at: '2026-09-03T00:05:00.000Z',
      },
      reworkOf: {
        taskId: 'task-0',
        attempt: 1,
        rejectedOutput: {
          output: null,
          problems: [{ path: 'output', message: 'required, missing' }],
          problemCount: 1,
          at: '2026-09-03T00:01:00.000Z',
        },
      },
    });
    const section = await screen.findByTestId('task-output-contract');
    expect(within(section).getByTestId('output-contract-field').textContent).toBe(
      'hosts列表（每项：文本）必填',
    );
    // What the contract is for comes first, before which attempt this one redoes.
    expect(section.textContent?.indexOf('Worker 交回结果时')).toBeLessThan(
      section.textContent?.indexOf('这次尝试重做') ?? -1,
    );
    const rework = within(section).getByTestId('task-rework-of');
    expect(rework.textContent).toMatch(/这次尝试重做第 1 次尝试/);
    expect(within(rework).getByTestId('task-rework-of-link')).toBeTruthy();
    expect(within(rework).getByTestId('task-rework-of-problems').textContent).toContain(
      'output：必填，但没有',
    );
    const rejected = within(section).getByTestId('task-rejected-output');
    expect(within(rejected).getByTestId('task-rejected-output-problems').textContent).toContain(
      'output.hosts：应为列表，实际是文本',
    );
    expect(rejected.textContent).toMatch(/最后一次被拒的报告在 \S+ \S+/);
    expect(rejected.textContent).not.toMatch(/（.*\(/);
    expect(rejected.textContent).toContain('web-1');
    expect(rejected.textContent).not.toContain('should-not-show');
    expect(within(rejected).getByTestId('task-rejected-output-redacted')).toBeTruthy();
  });

  it('a Task that is not a goal step’s attempt has no output contract section', async () => {
    renderDetail({ outputSchema: null, rejectedOutput: null, reworkOf: null });
    await screen.findByTestId('task-detail');
    expect(screen.queryByTestId('task-output-contract')).toBeNull();
  });
});

/** S11 GO11: a Task's observation scope, fixed at creation. */
describe('TaskDetail observation scope', () => {
  const GATE = '11111111-2222-4333-8444-555555555555';

  it('names the only gatekeepers the Task’s Workers can read through', async () => {
    renderDetail(
      { observeScope: [GATE] },
      scriptedHttp({
        list_action_requests: () => ({ items: [] }),
        resolve_refs: () => ({
          items: [{ kind: 'gatekeeper', id: GATE, name: 'Fixture CMDB', typeName: 'Gatekeeper' }],
        }),
      }),
    );
    const scope = await screen.findByTestId('task-observe-scope');
    expect(screen.getByText('观察范围')).toBeTruthy();
    await waitFor(() => expect(scope.textContent).toContain('Fixture CMDB'));
    expect(within(scope).getAllByTestId('task-observe-scope-gate')).toHaveLength(1);
    expect(scope.textContent).toContain('只能读取这些门');
    expect(scope.textContent).toContain('不会改变');
  });

  it('an empty scope says the Workers can read through no gatekeeper', async () => {
    renderDetail({ observeScope: [] });
    const scope = await screen.findByTestId('task-observe-scope');
    expect(scope.textContent).toContain('不能读取任何门');
    expect(within(scope).queryAllByTestId('task-observe-scope-gate')).toEqual([]);
  });

  it('a Task that sets no scope, or a kernel that predates it, shows no row', async () => {
    renderDetail({ observeScope: null });
    await screen.findByTestId('task-detail');
    expect(screen.queryByTestId('task-observe-scope')).toBeNull();
    cleanup();
    renderDetail();
    await screen.findByTestId('task-detail');
    expect(screen.queryByTestId('task-observe-scope')).toBeNull();
    expect(screen.queryByText('观察范围')).toBeNull();
  });
});

/** S10 E3-2a: an evaluation trial's Task. */
describe('TaskDetail evaluation purpose', () => {
  it('says the Task is an evaluation trial and names its principal as the evaluation service', async () => {
    renderDetail({ purpose: 'evaluation', onBehalfOf: 'p-eval', observeScope: [] });
    const purpose = await screen.findByTestId('task-purpose');
    expect(purpose.textContent).toContain('评测试跑');
    expect(purpose.textContent).toContain('不能出网');
    expect(purpose.textContent).toContain('治理 → 评测');
    expect(screen.getByTestId('task-on-behalf-of').textContent).toContain('评测服务');
    expect(screen.getByTestId('task-on-behalf-of').textContent).not.toContain('__');
  });

  it('a Task for anything else shows no purpose row', async () => {
    renderDetail({ purpose: null });
    await screen.findByTestId('task-detail');
    expect(screen.queryByTestId('task-purpose')).toBeNull();
    expect(screen.getByTestId('task-on-behalf-of').textContent).toContain('Alice');
  });
});

/** S11 AA5b: a Task the admin agent started (`invoke_worker` in a trial workspace, I-A7). */
describe('TaskDetail admin agent', () => {
  it('marks a Task the admin agent started for its administrator', async () => {
    renderDetail({ adminAgentSessionId: '33333333-3333-4333-8333-333333333333' });
    expect((await screen.findByTestId('task-admin-agent')).textContent).toContain(
      '由管理员智能体代为',
    );
    expect(screen.getByTestId('task-on-behalf-of').textContent).toContain('Alice');
  });

  it('a Task anyone else started carries no such mark', async () => {
    renderDetail();
    await screen.findByTestId('task-detail');
    expect(screen.queryByTestId('task-admin-agent')).toBeNull();
  });
  it('lists the tool calls the Worker reported under its runs (legacy 155), and reads none without a run', async () => {
    const http = scriptedHttp({
      list_action_requests: () => ({ items: [] }),
      get_task_tool_calls: () => ({
        taskId: 'task-1',
        items: [
          {
            workerRunId: 'run-1',
            sequence: 1,
            reportedAt: '2026-09-03T00:00:05.000Z',
            content: {
              kind: 'tool_call',
              text: 'read',
              toolCallId: 'call-1',
              name: 'read',
              outcome: 'done',
              redactedValues: 0,
              startedAt: '2026-09-03T00:00:01.000Z',
              endedAt: '2026-09-03T00:00:02.000Z',
            },
          },
        ],
      }),
    });
    renderDetail({}, http);
    const section = await screen.findByTestId('task-tool-calls');
    expect(await within(section).findAllByTestId('tool-call-record')).toHaveLength(1);
    // The Task is running: its Worker may still report, so 刷新 is there.
    expect(within(section).getByTestId('task-tool-calls-refresh')).toBeTruthy();
    cleanup();
    const noRuns = scriptedHttp({ list_action_requests: () => ({ items: [] }) });
    renderDetail({ workerRuns: [] }, noRuns);
    await screen.findByTestId('task-detail');
    expect(screen.queryByTestId('task-tool-calls')).toBeNull();
    expect(
      (noRuns.call as ReturnType<typeof vi.fn>).mock.calls.some(
        ([name]) => name === 'get_task_tool_calls',
      ),
    ).toBe(false);
  });
});
