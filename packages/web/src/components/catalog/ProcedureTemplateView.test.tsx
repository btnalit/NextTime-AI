// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityCaller } from '../../lib/clients.js';
import { ProcedureTemplateView } from './ProcedureTemplateView.js';

afterEach(cleanup);

const GATE = '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f10';

function http(operations: readonly unknown[] = []): CapabilityCaller {
  return {
    call: vi.fn(async (name: string) => {
      if (name === 'list_operations') return { items: operations };
      if (name === 'list_gatekeepers') return { items: [{ id: GATE, name: 'cert-gate' }] };
      if (name === 'resolve_refs') return { items: [] };
      throw new Error(`unscripted ${name}`);
    }) as CapabilityCaller['call'],
  };
}

const worker = { kind: 'worker', definitionId: 'wd-1', version: 2 };

describe('ProcedureTemplateView (S11 GO5d-2)', () => {
  it('reads each step as the goal plan made from it does: its place, what it waits for, where its inputs come from, who checks it', async () => {
    render(
      <ProcedureTemplateView
        http={http()}
        status="published"
        steps={[
          {
            ...worker,
            key: 'fetch',
            input: { mode: 'safe' },
            bindings: [{ to: 'target.site', from: '$params', path: 'site' }],
            outputSchema: { type: 'object', properties: { hosts: { type: 'array' } } },
            maxAttempts: 2,
          },
          { kind: 'verify', description: 'Every host answers.' },
          {
            ...worker,
            description: 'apply the certificates',
            bindings: [{ to: 'hosts', from: 'fetch', path: 'hosts' }],
          },
          { ...worker, key: 'notify', dependsOn: [] },
          {
            kind: 'verify',
            description: 'The certificate is valid.',
            check: {
              kind: 'observe_predicate',
              key: 'valid',
              check: {
                gatekeeperId: GATE,
                operation: 'cert.status',
                expect: { path: 'state', op: 'eq', value: 'valid' },
              },
            },
          },
        ]}
        parameters={{
          type: 'object',
          // jsonb's own key order: the required field is listed first all the same.
          properties: {
            threshold: { type: 'integer' },
            site: { type: 'string', description: 'which site' },
          },
          required: ['site'],
        }}
      />,
    );
    expect(screen.getByTestId('procedure-template-summary').textContent).toMatch(
      /可以用这个流程生成目标/,
    );
    const steps = screen.getAllByTestId('procedure-template-step');
    expect(steps).toHaveLength(5);
    const [fetch, confirm, apply, notify, check] = steps as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    expect(within(fetch).getByTestId('procedure-template-step-key').textContent).toMatch(
      /^计划里的步骤名 fetch$/,
    );
    expect(within(fetch).getByTestId('procedure-template-step-lines').textContent).toContain(
      '最先开始',
    );
    expect(within(fetch).getByTestId('procedure-template-binding').textContent).toMatch(
      /^输入 target\.site 来自启动参数的 site$/,
    );
    expect(fetch.textContent).toContain('最多尝试 2 次');
    expect(within(fetch).getByTestId('procedure-template-output-contract')).toBeTruthy();
    expect(within(confirm).getByTestId('procedure-template-confirm').textContent).toMatch(
      /由请求人确认/,
    );
    // No key of its own: step-<its place>; waits for the plan step before it.
    expect(within(apply).getByTestId('procedure-template-step-key').textContent).toMatch(
      /^计划里的步骤名 step-3$/,
    );
    expect(apply.textContent).toContain('等上一步 fetch 完成后开始');
    expect(within(apply).getByTestId('procedure-template-binding').textContent).toMatch(
      /^输入 hosts 来自步骤 fetch 输出的 hosts$/,
    );
    expect(notify.textContent).toContain('不等其他步骤，一开始就运行');
    await waitFor(() =>
      expect(within(check).getByTestId('procedure-template-check').textContent).toMatch(
        /在目标里由平台检查：在门「cert-gate」上观察 cert\.status/,
      ),
    );
    const parameters = screen.getByTestId('procedure-template-parameters');
    const fields = within(parameters).getAllByTestId('output-contract-field');
    expect(fields.map((field) => field.textContent)).toEqual([
      expect.stringMatching(/^site.*文本.*必填.*which site$/),
      expect.stringMatching(/^threshold/),
    ]);
    expect(screen.queryByTestId('procedure-template-issues')).toBeNull();
    expect(screen.queryByTestId('procedure-template-binding-issue')).toBeNull();
    expect(screen.getByTestId('procedure-detail-steps').textContent).toContain('"$params"');
  });

  it('a Procedure no goal can be made from says why, and shows no place in a plan (GO19b)', () => {
    const { unmount } = render(
      <ProcedureTemplateView
        http={http()}
        status="published"
        steps={[
          { ...worker, bindings: [{ to: 'site', from: '$params', path: 'site' }] },
          { kind: 'operation', gatekeeperId: GATE, operationName: 'svc.restart' },
        ]}
        operations={null}
        parameters={null}
      />,
    );
    expect(screen.getByTestId('procedure-template-manual').textContent).toMatch(
      /还没有记录第 2 步（svc\.restart）.*发布一个新版本就会记下来。 它仍然可以照着手工执行。$/,
    );
    expect(screen.queryByTestId('procedure-template-parameters')).toBeNull();
    // UX acceptance of #722 (P3-3): it makes no plan, so no step has a place in one.
    expect(screen.queryByTestId('procedure-template-step-key')).toBeNull();
    expect(screen.queryByTestId('procedure-template-step-lines')).toBeNull();
    expect(screen.queryByTestId('procedure-template-binding-issue')).toBeNull();
    unmount();
    render(
      <ProcedureTemplateView
        http={http()}
        status="published"
        steps={[{ kind: 'verify', description: 'ok' }]}
        parameters={null}
      />,
    );
    expect(screen.getByTestId('procedure-template-manual').textContent).toMatch(
      /没有运行 Worker 或执行动作的步骤/,
    );
  });

  it('GO19b: an action says its reach, the version it was published with and its params; a checkpoint who answers it', async () => {
    const act = { kind: 'operation', gatekeeperId: GATE, operationName: 'svc.restart' };
    render(
      <ProcedureTemplateView
        http={http([
          {
            gatekeeperId: GATE,
            name: 'svc.restart',
            mode: 'execute',
            blastRadius: 'high',
            autoApprovable: false,
            version: 4,
            status: 'published',
          },
        ])}
        status="published"
        steps={[
          { kind: 'approval', description: 'Go on?\nRead the scan first.', key: 'ask' },
          {
            ...act,
            key: 'act',
            params: { site: 'east' },
            bindings: [{ to: 'host', from: '$params', path: 'host' }],
            maxAttempts: 2,
          },
          { ...act, key: 'again', dependsOn: [] },
          {
            kind: 'approval',
            description: 'Keep it?',
            key: 'keep',
            approver: { kind: 'gate', gatekeeperId: GATE },
            timeoutSeconds: 3600,
          },
        ]}
        operations={[
          { stepIndex: 1, operationVersion: 3, acts: true },
          { stepIndex: 2, operationVersion: 4, acts: true },
        ]}
        parameters={{ type: 'object', properties: { host: { type: 'string' } } }}
      />,
    );
    expect(screen.queryByTestId('procedure-template-manual')).toBeNull();
    expect(screen.getByTestId('procedure-template-acts').textContent).toMatch(
      /^动作由平台以请求人的授权发起/,
    );
    const [ask, acts, again, keep] = screen.getAllByTestId('procedure-template-step') as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    expect(within(ask).getByText(/^Go on\?/).className).toBe('pre-wrap');
    expect(within(ask).getByTestId('procedure-template-decider').textContent).toMatch(
      /^由.*请求人.*决定，最多等 .*；不批准任何动作$/,
    );
    expect((await within(acts).findByTestId('procedure-template-action-reach')).textContent).toBe(
      '高影响',
    );
    // Another version is published now: what follows from that is said before a goal is refused.
    expect(within(acts).getByTestId('procedure-template-action-version').textContent).toMatch(
      /^流程发布时，这个动作是 v3 版，现在发布的是 v4：/,
    );
    expect(acts.textContent).toMatch(/参数 host 来自启动参数的 host/);
    expect(within(acts).getByTestId('procedure-template-params').textContent).toContain('"east"');
    expect(within(acts).queryByTestId('procedure-template-action-bare')).toBeNull();
    expect(
      (await within(again).findByTestId('procedure-template-action-version')).textContent,
    ).toBe('流程发布时，这个动作是 v4 版');
    expect(within(again).getByTestId('procedure-template-action-bare').textContent).toBe(
      '不带参数执行',
    );
    await waitFor(() =>
      expect(within(keep).getByTestId('procedure-template-decider').textContent).toContain(
        'cert-gate',
      ),
    );
    // `again` starts at once, whatever `ask` is answered, and `keep` after it.
    expect(screen.getByTestId('procedure-unheld-steps').textContent).toMatch(
      /^步骤 again、keep 不等检查点 ask：.*提一个新版本，让那一步等它。$/,
    );
  });

  it('RS2: a check the platform makes says what it asks of the time before the goal’s work; a confirmation does not', () => {
    const observe = (key: string, intent?: 'hold') => ({
      kind: 'verify' as const,
      description: key,
      check: {
        kind: 'observe_predicate' as const,
        key,
        check: {
          gatekeeperId: GATE,
          operation: 'cert.status',
          expect: { path: 'state', op: 'eq' as const, value: 'valid' },
        },
        ...(intent ? { intent } : {}),
      },
    });
    const { rerender } = render(
      <ProcedureTemplateView
        http={http()}
        status="published"
        steps={[
          worker,
          observe('valid'),
          observe('up', 'hold'),
          { kind: 'verify', description: 'ok' },
        ]}
        parameters={null}
      />,
    );
    expect(
      screen.getAllByTestId('procedure-template-check-intent').map((line) => line.textContent),
    ).toEqual(['期望变化开工前应当还不成立，做完才成立', '要求保持开工前就应当成立，做完仍然成立']);
    expect(screen.queryByTestId('procedure-holds-only')).toBeNull();
    // With nothing but 要求保持 a goal of it is refused once a step can act, which publishing lets by.
    rerender(
      <ProcedureTemplateView
        http={http()}
        status="published"
        steps={[worker, observe('up', 'hold'), { kind: 'verify', description: 'ok' }]}
        parameters={null}
      />,
    );
    expect(screen.getByTestId('procedure-holds-only').textContent).toMatch(
      /有步骤会动手的话，用这个流程提目标会被拒绝，只能给勾选了「每次运行只读」的定时任务用/,
    );
  });

  it('a draft is a template once published, and a binding the page can tell is wrong is marked where it is read', () => {
    render(
      <ProcedureTemplateView
        http={http()}
        status="draft"
        steps={[
          {
            ...worker,
            key: 'scan',
            outputSchema: { type: 'object' },
            bindings: [
              { to: 'site', from: '$params', path: 'site' },
              { to: 'zone', from: '$params', path: 'zone' },
            ],
          },
          { ...worker, bindings: [{ to: 'skus', from: 'missing', path: 'skus' }] },
        ]}
        parameters={{
          type: 'object',
          properties: { site: { type: 'string' } },
          additionalProperties: false,
        }}
      />,
    );
    expect(screen.getByTestId('procedure-template-summary').textContent).toMatch(/^发布后可以/);
    expect(screen.getByTestId('procedure-template-issues').textContent).toMatch(/发布时会被拒/);
    expect(
      screen.getAllByTestId('procedure-template-binding-issue').map((line) => line.textContent),
    ).toEqual([
      expect.stringMatching(/启动参数里没有声明 zone/),
      expect.stringMatching(/没有叫 missing 的 Worker 步骤/),
    ]);
  });

  it('UX acceptance of #764 (P3-2): a next-version draft with a binding problem is fixed on the version in use, not copied into a new Procedure', () => {
    render(
      <ProcedureTemplateView
        http={http()}
        status="draft"
        steps={[{ ...worker, bindings: [{ to: 'skus', from: 'missing', path: 'skus' }] }]}
        parameters={null}
        inUseVersion={2}
      />,
    );
    const issues = screen.getByTestId('procedure-template-issues').textContent ?? '';
    expect(issues).toMatch(/请丢弃这份草稿，再在已发布的 v2 上用「编辑（新版本草稿）」/);
    expect(issues).not.toMatch(/另存为新的流程/);
  });

  it('a step it cannot read is shown as it is', () => {
    render(
      <ProcedureTemplateView
        http={http()}
        status="published"
        steps={[{ kind: 'mystery', x: 1 }]}
        parameters={null}
      />,
    );
    expect(screen.getByTestId('procedure-template-step').textContent).toContain('"mystery"');
  });
});
