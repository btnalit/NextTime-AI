// @vitest-environment jsdom
import type { OutcomeTallyWire, SkillStatsWire, SkillUsageWire } from '@nexttime/shared';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { SkillUsageSection } from './SkillUsage.js';

afterEach(() => {
  cleanup();
});

const SKILL = '11111111-2222-4333-8444-555555555555';
const WORKER = '66666666-7777-4888-8999-000000000000';
const ENV_A = `v1:${'a'.repeat(64)}`;

function workspaceAs(role: string) {
  return {
    id: 'ws-1',
    name: 'Acme',
    createdAt: '2026-01-01T00:00:00Z',
    principalCount: 1,
    gatekeeperCount: 0,
    caller: { id: 'p-1', role, displayName: 'Reader', kind: 'human' },
  };
}

function usage(patch: Partial<SkillUsageWire> = {}): SkillUsageWire {
  return {
    runs: 0,
    text: { inPrompt: 0, read: 0, notRead: 0, unknown: 0 },
    tasks: { completed: 0, failed: 0, cancelled: 0, inProgress: 0 },
    lastUsedAt: null,
    ...patch,
  };
}

function tally(
  primary: readonly [number, number],
  proxy: readonly [number, number] = [0, 0],
): OutcomeTallyWire {
  const tier = ([achieved, notAchieved]: readonly [number, number]) => ({
    achieved,
    notAchieved,
    total: achieved + notAchieved,
    attainment: achieved + notAchieved > 0 ? achieved / (achieved + notAchieved) : null,
  });
  return {
    primary: tier(primary),
    proxy: tier(proxy),
    byBasis: [
      { basis: 'verified_by_check', achieved: 0, notAchieved: 0 },
      { basis: 'requester', achieved: primary[0], notAchieved: primary[1] },
      { basis: 'reviewer_assessed', achieved: 0, notAchieved: 0 },
      { basis: 'agent_reported', achieved: proxy[0], notAchieved: proxy[1] },
    ],
    refuted: 0,
  };
}

const RECENT = new Date(Date.now() - 5 * 60_000).toISOString();

function stats(patch: Partial<SkillStatsWire> = {}): SkillStatsWire {
  return {
    skillId: SKILL,
    name: 'restart-web',
    reviewStreak: 3,
    versions: [
      {
        version: 3,
        status: 'draft',
        usage: usage(),
        outcomes: tally([0, 0]),
        outcomesWithoutText: tally([0, 0]),
        reviewSuggested: false,
        segments: [],
      },
      {
        version: 2,
        status: 'published',
        usage: usage({
          runs: 8,
          tasks: { completed: 1, failed: 4, cancelled: 1, inProgress: 1 },
          lastUsedAt: RECENT,
        }),
        outcomes: tally([1, 2], [0, 1]),
        outcomesWithoutText: tally([0, 0]),
        reviewSuggested: true,
        segments: [
          {
            environmentDigest: null,
            usage: usage({ runs: 1, lastUsedAt: RECENT }),
            outcomes: tally([0, 0]),
            outcomesWithoutText: tally([0, 0]),
            reviewSuggested: false,
          },
          {
            environmentDigest: ENV_A,
            usage: usage({ runs: 7, lastUsedAt: RECENT }),
            outcomes: tally([1, 3]),
            outcomesWithoutText: tally([0, 0]),
            reviewSuggested: true,
          },
        ],
      },
      {
        version: 1,
        status: 'deprecated',
        usage: usage({ runs: 2, tasks: { ...usage().tasks, completed: 1 }, lastUsedAt: RECENT }),
        outcomes: tally([1, 0], [1, 0]),
        outcomesWithoutText: tally([0, 0]),
        reviewSuggested: false,
        segments: [
          {
            environmentDigest: ENV_A,
            usage: usage({ runs: 2, lastUsedAt: RECENT }),
            outcomes: tally([1, 0], [1, 0]),
            outcomesWithoutText: tally([0, 0]),
            reviewSuggested: false,
          },
        ],
      },
    ],
    failureGroups: [
      {
        skillVersion: 2,
        workerDefinition: { id: WORKER, version: 1, name: 'fixer' },
        category: 'limit_reached',
        refusal: 'none',
        textReached: true,
        tasks: 2,
        lastFailedAt: RECENT,
      },
      {
        skillVersion: 2,
        workerDefinition: { id: WORKER, version: 1, name: null },
        category: 'worker_error',
        refusal: 'denied',
        textReached: true,
        tasks: 1,
        lastFailedAt: RECENT,
      },
    ],
    ...patch,
  };
}

function scriptedHttp(
  role: string,
  getStats: () => unknown,
): CapabilityCaller & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    call: vi.fn(async (name: string) => {
      calls.push(name);
      if (name === 'get_workspace') return workspaceAs(role);
      if (name === 'get_skill_stats') return getStats();
      throw new Error(`unscripted capability ${name}`);
    }) as CapabilityCaller['call'],
  };
}

function show(http: CapabilityCaller) {
  return render(
    <PermissionsProvider>
      <SkillUsageSection http={http} skillId={SKILL} />
    </PermissionsProvider>,
  );
}

describe('SkillUsageSection (S11 W1a E2-1)', () => {
  it('RS3: beside the rate, how many of its outcomes were marked as not achieved afterwards; none says nothing', async () => {
    const base = stats();
    const versions = base.versions.map((version) =>
      version.version === 2
        ? { ...version, outcomes: { ...version.outcomes, refuted: 2 }, segments: [] }
        : version,
    );
    show(scriptedHttp('builder', () => ({ ...base, versions })));
    await screen.findByTestId('skill-usage-version-2');
    expect(
      screen.getAllByTestId('skill-usage-attainment-refuted').map((said) => said.textContent),
    ).toEqual(['其中 2 个结果事后标为没达成']);
  });

  it('per version: runs, Task results, the attainment rate with its sample, proxy outcomes apart', async () => {
    const http = scriptedHttp('builder', () => stats());
    show(http);
    const v2 = await screen.findByTestId('skill-usage-version-2');
    expect(v2.textContent).toContain('8 次');
    // #1411 UX P3: the time is the last run's, not a window of days.
    expect(v2.textContent).toMatch(/8 次 · 最近一次 /);
    expect(v2.textContent).toContain('完成 1 · 失败 4 · 取消 1 · 进行中 1');
    expect(within(v2).getAllByTestId('skill-usage-attainment')[0]?.textContent).toBe('1 / 3');
    // The agent's report is shown apart, never in the rate.
    expect(within(v2).getAllByTestId('skill-usage-proxy')[0]?.textContent).toContain(
      '达成 0 · 未达成 1',
    );
    expect(within(v2).getAllByTestId('skill-usage-proxy')[0]?.textContent).toContain(
      '不计入达成率',
    );
    // The joint-attribution wording (coordinator decision, fork 4).
    expect(screen.getByTestId('skill-usage-attribution').textContent).toContain(
      '所在的对话轮、目标步骤或目标被判达成，不是这个 Skill 让它达成',
    );
    // A version no run loaded gets no block; a draft (never mounted) is not listed as unused.
    expect(screen.queryByTestId('skill-usage-version-3')).toBeNull();
    expect(screen.queryByTestId('skill-usage-never-loaded')).toBeNull();
    expect(screen.getByTestId('skill-usage-version-1')).toBeTruthy();
  });

  it('published versions no run loaded share one line, listed the Chinese way', async () => {
    const unused = (version: number, status: 'published' | 'deprecated') => ({
      version,
      status,
      usage: usage(),
      outcomes: tally([0, 0]),
      outcomesWithoutText: tally([0, 0]),
      reviewSuggested: false,
      segments: [],
    });
    const base = stats();
    show(
      scriptedHttp('builder', () =>
        stats({
          versions: [
            unused(4, 'published'),
            ...base.versions.filter((version) => version.version === 2),
            unused(1, 'deprecated'),
          ],
        }),
      ),
    );
    expect((await screen.findByTestId('skill-usage-never-loaded')).textContent).toBe(
      'v4、v1 还没有被运行加载过。',
    );
  });

  it('「建议复核」 shows on the version and on the environment it comes from; unknown is its own segment', async () => {
    show(scriptedHttp('builder', () => stats()));
    const v2 = await screen.findByTestId('skill-usage-version-2');
    expect(screen.getByTestId('skill-usage-version-2-review').textContent).toBe('建议复核');
    expect(screen.queryByTestId('skill-usage-version-1-review')).toBeNull();

    // Legacy 668: the list with the environment the review comes from is open already.
    const segments = screen.getByTestId('skill-usage-version-2-segments') as HTMLDetailsElement;
    expect(segments.open).toBe(true);
    const known = within(v2).getByTestId(`skill-usage-version-2-segment-${ENV_A}`);
    expect(known.textContent).toContain('v1:aaaaaaaaaaaa');
    expect(within(known).getByTestId(`skill-usage-version-2-segment-${ENV_A}-review`)).toBeTruthy();
    const unknown = within(v2).getByTestId('skill-usage-version-2-segment-unknown');
    expect(unknown.textContent).toContain('环境未知');
    expect(
      within(unknown).queryByTestId('skill-usage-version-2-segment-unknown-review'),
    ).toBeNull();
    expect(unknown.textContent).toContain('还没有结果');
  });

  it('legacy 495: the reason for 「建议复核」, what 「环境未知」 means and the whole fingerprint are in words, not only on hover', async () => {
    show(scriptedHttp('builder', () => stats()));
    const v2 = await screen.findByTestId('skill-usage-version-2');
    const reason = within(v2).getByTestId('skill-usage-version-2-review-reason');
    expect(reason.textContent).toBe('同一运行环境下最近 3 个结果都未达成');
    expect(within(v2).getByTestId('skill-usage-version-2-review').getAttribute('title')).toBeNull();

    expect(within(v2).getByTestId('skill-usage-version-2-segments-note').textContent).toContain(
      '定义版本、模型、镜像、平台版本和系统提示（不含 Skill 正文）都相同',
    );
    const known = within(v2).getByTestId(`skill-usage-version-2-segment-${ENV_A}`);
    expect(within(known).getByTestId('usage-environment-digest').textContent).toBe(ENV_A);
    expect(
      within(known).getByTestId(`skill-usage-version-2-segment-${ENV_A}-review-reason`).textContent,
    ).toBe('同一运行环境下最近 3 个结果都未达成');
    const unknown = within(v2).getByTestId('skill-usage-version-2-segment-unknown');
    expect(within(unknown).getByTestId('usage-environment-unknown').textContent).toContain(
      '没有上报环境',
    );
  });

  it.each([
    ['a verdict', { evaluation: { verdict: 'non_inferior' } }, '不差于基线'],
    ['an evaluation that ended without one', { evaluation: { verdict: null } }, '评测没有给出结果'],
    ['no evaluation', { evaluation: null }, '没有评测过'],
    ['a publish that recorded none of this', null, '没有记录'],
  ] as const)(
    'RS4-2: %s at publish, on the line above the rate and on the version alone',
    async (_, publishEvidence, said) => {
      const versions = stats().versions.map((version) =>
        version.version === 2 ? { ...version, publishEvidence } : version,
      );
      show(scriptedHttp('builder', () => stats({ versions })));
      const numbers = await screen.findByTestId('skill-usage-version-2-numbers');
      expect(within(numbers).getByTestId('skill-usage-publish-verdict').textContent).toBe(said);
      const labels = [...numbers.querySelectorAll('dt')].map((label) => label.textContent);
      expect(labels[labels.indexOf('发布时的评测') + 1]).toBe('达成率');
      // Not on its environments, and not on a version the kernel said nothing of.
      expect(screen.getAllByTestId('skill-usage-publish-verdict')).toHaveLength(1);
    },
  );

  it('RS4-2: a draft some run loaded has no line of what it was published on', async () => {
    const versions = stats().versions.map((version) =>
      version.version === 2
        ? { ...version, status: 'draft' as const, publishEvidence: null }
        : version,
    );
    show(scriptedHttp('builder', () => stats({ versions })));
    await screen.findByTestId('skill-usage-version-2-numbers');
    expect(screen.queryByTestId('skill-usage-publish-verdict')).toBeNull();
  });

  it('failed Tasks grouped by version, Worker definition, category and what refused them', async () => {
    show(scriptedHttp('owner', () => stats()));
    const groups = await screen.findAllByTestId('skill-usage-failure-group');
    expect(groups).toHaveLength(2);
    expect(groups[0]?.textContent).toMatch(/v2 · Worker fixer v1 · 2 个 Task/);
    expect(groups[0]?.textContent).toContain('超出时长或 token 预算');
    expect(groups[0]?.textContent).toContain('没有被拒绝的操作');
    expect(groups[1]?.textContent).toContain('未命名的定义');
    expect(groups[1]?.textContent).toContain('有操作被策略拒绝');
  });

  it('legacy 1238: how many runs read the text, and what the rate leaves out for want of it', async () => {
    const [draft, published] = stats().versions;
    if (!draft || !published) throw new Error('two versions expected');
    const [group] = stats().failureGroups;
    if (!group) throw new Error('a failure group expected');
    show(
      scriptedHttp('builder', () =>
        stats({
          versions: [
            {
              ...published,
              usage: { ...published.usage, text: { inPrompt: 4, read: 1, notRead: 6, unknown: 1 } },
              outcomesWithoutText: tally([2, 3]),
              segments: [],
            },
          ],
          failureGroups: [{ ...group, textReached: false }],
        }),
      ),
    );
    const block = await screen.findByTestId('skill-usage-version-2');
    expect(within(block).getByTestId('skill-usage-text').textContent).toBe(
      '放进系统提示 4 次 · Worker 自己读到 1 次 · 没读 6 次 · 无法确定 1 次',
    );
    expect(within(block).getByTestId('skill-usage-without-text').textContent).toContain(
      '达成 2 · 未达成 3',
    );
    expect(within(block).getByTestId('skill-usage-attainment').textContent).toBe('1 / 3');
    expect(screen.getByTestId('skill-usage-failure-without-text')).toBeTruthy();
  });

  it.each([
    ['judged', tally([1, 2]), '达成 1 · 未达成 2'],
    ['proxy', tally([0, 0], [2, 1]), '代理指标：达成 2 · 未达成 1'],
  ])(
    'legacy 1238: with only %s outcomes left out, the rate says none count, not that there are none',
    async (_kind, outcomesWithoutText, listed) => {
      const published = stats().versions.find((version) => version.version === 2);
      if (!published) throw new Error('a used version expected');
      show(
        scriptedHttp('builder', () =>
          stats({
            versions: [
              { ...published, outcomes: tally([0, 0]), outcomesWithoutText, segments: [] },
            ],
          }),
        ),
      );
      const block = await screen.findByTestId('skill-usage-version-2');
      expect(block.textContent).toContain('没有可计入的结果');
      expect(block.textContent).not.toContain('还没有结果');
      expect(within(block).getByTestId('skill-usage-without-text').textContent).toBe(
        `${listed}Worker 没有拿到正文，或无法确定`,
      );
    },
  );

  it('says so when no run has loaded any version, and when nothing failed', async () => {
    show(
      scriptedHttp('builder', () =>
        stats({
          versions: [
            {
              version: 1,
              status: 'published',
              usage: usage(),
              outcomes: tally([0, 0]),
              outcomesWithoutText: tally([0, 0]),
              reviewSuggested: false,
              segments: [],
            },
          ],
          failureGroups: [],
        }),
      ),
    );
    expect((await screen.findByTestId('skill-usage-empty')).textContent).toContain(
      '还没有运行加载过',
    );
    expect(screen.queryByTestId('skill-usage-failures')).toBeNull();
  });

  it('a member sees no section and asks for nothing', async () => {
    const http = scriptedHttp('member', () => stats());
    show(http);
    await waitFor(() => expect(http.calls).toContain('get_workspace'));
    expect(screen.queryByTestId('skill-usage')).toBeNull();
    expect(http.calls).not.toContain('get_skill_stats');
  });

  it('a read error says so with a retry; a refusal shows nothing', async () => {
    let fail: unknown = new HttpError('capability_error', 'boom', 'internal');
    const http = scriptedHttp('builder', () => {
      throw fail;
    });
    const view = show(http);
    expect(await screen.findByTestId('skill-usage-error')).toBeTruthy();
    view.unmount();

    fail = new HttpError('capability_error', 'no', 'forbidden');
    const refusing = scriptedHttp('builder', () => {
      throw fail;
    });
    show(refusing);
    await waitFor(() => expect(refusing.calls).toContain('get_skill_stats'));
    await waitFor(() => expect(screen.queryByTestId('skill-usage')).toBeNull());
    expect(screen.queryByTestId('skill-usage-error')).toBeNull();
  });
});
