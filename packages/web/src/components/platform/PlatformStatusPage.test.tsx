// @vitest-environment jsdom
import type { PlatformStatusWire } from '@nexttime/shared';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { hrefs } from '../../lib/router.js';
import { PlatformStatusPage } from './PlatformStatusPage.js';
import { feedFreshness, platformUpdates } from './test-fixtures.js';

afterEach(cleanup);

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const handler = handlers[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

function renderPage(http: CapabilityCaller) {
  return render(
    <PermissionsProvider>
      <PlatformStatusPage http={http} />
    </PermissionsProvider>,
  );
}

function status(overrides: Partial<PlatformStatusWire> = {}): PlatformStatusWire {
  return {
    health: [
      { service: 'kernel', status: 'ok' },
      { service: 'postgres', status: 'ok' },
      { service: 'llm-proxy', status: 'ok' },
      { service: 'worker-supervisor', status: 'down', detail: 'connect ECONNREFUSED' },
      { service: 'egress-proxy', status: 'unknown', detail: 'loopback-only by design' },
    ],
    backup: {
      status: 'fresh',
      lastSuccessAt: '2026-09-21T19:30:00.000Z',
      stale: false,
      maxAgeHours: 26,
      detail: 'last successful backup 2026-09-21T19:30:00Z (4h30m old, limit 26h)',
    },
    llmUsage30d: {
      windowDays: 30,
      totalCostUsd: 12.5,
      totalInputTokens: 1000,
      totalOutputTokens: 2000,
      callCount: 42,
    },
    recentAudit: [],
    attachmentProcessing: null,
    checkedAt: '2026-09-22T00:00:00.000Z',
    ...overrides,
  };
}

describe('PlatformStatusPage', () => {
  it('an unhealthy service leads to its own page where there is one; a healthy or unprobed one does not', async () => {
    const http = scriptedHttp({
      platform_status: () =>
        status({
          health: [
            { service: 'postgres', status: 'down', detail: 'timeout' },
            { service: 'llm-proxy', status: 'degraded', detail: 'HTTP 503' },
            { service: 'worker-supervisor', status: 'down', detail: 'fetch failed' },
            { service: 'egress-proxy', status: 'unknown', detail: 'loopback-only' },
            { service: 'gate:monitor', status: 'down', detail: 'fetch failed' },
            { service: 'gate:tickets', status: 'ok' },
          ],
        }),
    });
    renderPage(http);

    await screen.findByTestId('status-health');
    const rows = screen
      .getAllByTestId('status-health-entry')
      .map((row) => within(row).queryByTestId('status-health-link')?.getAttribute('href') ?? null);
    expect(rows).toEqual([
      null,
      hrefs.platformModels(),
      hrefs.platformRuntime(),
      null,
      hrefs.platformIntegrations(),
      null,
    ]);
  });

  it('renders health chips for every probed service, the backup freshness and 30-day usage', async () => {
    const http = scriptedHttp({ platform_status: () => status() });
    renderPage(http);

    const health = await screen.findByTestId('status-health');
    expect(health.textContent).toContain('kernel');
    expect(health.textContent).toContain('worker-supervisor');
    expect(health.textContent).toContain('egress-proxy');
    // Batch 10b: the same strip as 概览, counting the rows under it.
    const cells = Array.from(
      screen.getByTestId('status-health-strip').querySelectorAll('.dp-strip-count'),
    ).map((cell) => Number(cell.textContent));
    expect(cells.reduce((sum, count) => sum + count, 0)).toBe(
      screen.getAllByTestId('status-health-entry').length,
    );

    const backup = screen.getByTestId('status-backup');
    expect(backup.textContent).toContain('正常');
    expect(backup.textContent).toContain('26 小时以内');
    expect(screen.getByTestId('status-backup-facts').textContent).toContain('09-2');
    const usage = screen.getByTestId('status-llm-usage');
    expect(usage.textContent).toContain('42');
    expect(usage.textContent).toContain('$12.50');
  });

  it('D-28: a stale backup is a danger chip that says what to check; unknown says why it cannot tell', async () => {
    const stale = scriptedHttp({
      platform_status: () =>
        status({
          backup: {
            status: 'stale',
            lastSuccessAt: '2026-09-19T19:30:00.000Z',
            stale: true,
            maxAgeHours: 26,
            detail: 'last successful backup 2026-09-19T19:30:00Z is 52h30m old (> 26h)',
          },
        }),
    });
    renderPage(stale);
    const backup = await screen.findByTestId('status-backup');
    expect(backup.textContent).toContain('已过期');
    expect(backup.textContent).toContain('backup 服务的日志');
    cleanup();

    const unknown = scriptedHttp({
      platform_status: () =>
        status({
          backup: {
            status: 'unknown',
            lastSuccessAt: null,
            stale: null,
            maxAgeHours: 26,
            detail: 'no backup marker at /data/backups/last-success',
          },
        }),
    });
    renderPage(unknown);
    const unknownBackup = await screen.findByTestId('status-backup');
    expect(unknownBackup.textContent).toContain('未知');
    // Never the old "not configured" placeholder.
    expect(unknownBackup.textContent).not.toContain('未配置');
    expect(screen.getByTestId('status-backup-facts').textContent).toContain('—');
    // The kernel's own reason stays behind the technical-details disclosure.
    expect(screen.getByTestId('status-backup-detail').textContent).toContain('no backup marker');
  });

  it('ui-audit ST2: each health row shows the service name before the chip, and the egress-proxy unknown status carries a visible explanation', async () => {
    const http = scriptedHttp({ platform_status: () => status() });
    renderPage(http);

    const entries = await screen.findAllByTestId('status-health-entry');
    const egress = entries.find((entry) => entry.textContent?.includes('egress-proxy'));
    expect(egress).toBeTruthy();
    // Name renders before the chip's own text in DOM order (default zh-CN: chip reads "未知").
    const nameIndex = egress?.textContent?.indexOf('egress-proxy') ?? -1;
    const chipIndex = egress?.textContent?.indexOf('未知') ?? -1;
    expect(nameIndex).toBeGreaterThanOrEqual(0);
    expect(nameIndex).toBeLessThan(chipIndex);

    // Design review P3-8: a service with no detail reads in words, never its raw status.
    const kernel = entries.find((entry) => entry.textContent?.includes('kernel'));
    expect(kernel?.textContent).toContain('健康');
    expect(kernel?.querySelector('button')).toBeNull();

    const note = screen.getByTestId('status-egress-proxy-unknown-note');
    expect(note.textContent).toContain('按设计不对外暴露');
    // The kernel's own internal-path-bearing detail never renders as visible text.
    expect(egress?.textContent).not.toContain('packages/egress-proxy');

    // A different service does not get the egress-only note.
    const kernelEntry = entries.find((entry) => entry.textContent?.includes('kernel'));
    expect(kernelEntry?.querySelector('[data-testid="status-egress-proxy-unknown-note"]')).toBe(
      null,
    );
  });

  it('ui-audit ST2: 30-day usage numbers render with thousands separators', async () => {
    const http = scriptedHttp({
      platform_status: () =>
        status({
          llmUsage30d: {
            windowDays: 30,
            totalCostUsd: 1234.5,
            totalInputTokens: 1234567,
            totalOutputTokens: 89012,
            callCount: 3456,
          },
        }),
    });
    renderPage(http);
    const usage = await screen.findByTestId('status-llm-usage');
    expect(usage.textContent).toContain((3456).toLocaleString());
    expect(usage.textContent).toContain((1234567).toLocaleString());
    expect(usage.textContent).toContain((89012).toLocaleString());
  });

  it('shows an empty state with zero platform audit rows', async () => {
    const http = scriptedHttp({ platform_status: () => status({ recentAudit: [] }) });
    renderPage(http);
    expect((await screen.findByTestId('status-audit-empty')).textContent).toContain('最近 1000 条');
  });

  it('renders the recent platform audit rows via formatAuditActor', async () => {
    const http = scriptedHttp({
      platform_status: () =>
        status({
          recentAudit: [
            {
              id: 'a-1',
              action: 'set_active_runtime_image',
              actorUserId: 'u-1',
              actorLogin: 'admin',
              resourceType: 'platform_settings',
              resourceId: null,
              payload: {},
              createdAt: '2026-09-22T00:00:00.000Z',
              actingThrough: null,
              actingSessionId: null,
            },
          ],
        }),
    });
    renderPage(http);
    const list = await screen.findByTestId('status-audit-list');
    // P1-14: named for what happened, never the interface name.
    expect(list.textContent).toContain('切换活动镜像');
    expect(list.textContent).not.toContain('set_active_runtime_image');
    expect(list.textContent).toContain('admin');
  });

  it('最近平台改动 shows the newest ten; the rest are under 查看全部', async () => {
    const recentAudit = Array.from({ length: 14 }, (_, index) => ({
      id: `a-${index}`,
      action: 'set_user_status',
      actorUserId: 'u-1',
      actorLogin: 'admin',
      resourceType: 'user',
      resourceId: null,
      payload: { params: { status: 'disabled' } },
      createdAt: '2026-09-22T00:00:00.000Z',
      actingThrough: null,
      actingSessionId: null,
    }));
    renderPage(scriptedHttp({ platform_status: () => status({ recentAudit }) }));
    await screen.findByTestId('status-audit-list');
    expect(screen.getAllByTestId('status-audit-row')).toHaveLength(10);
    expect(screen.getAllByTestId('status-audit-row')[0]?.textContent).toContain('停用用户');
    expect(screen.getByRole('link', { name: '查看全部' }).getAttribute('href')).toBe(
      '#/platform/audit',
    );
  });

  it('legacy 628: a refused recent change says 被拦下 with its code; a successful one does not', async () => {
    const base = {
      id: 'a-1',
      action: 'set_active_runtime_image',
      actorUserId: 'u-1',
      actorLogin: 'admin',
      resourceType: 'platform_settings',
      resourceId: null,
      payload: {},
      createdAt: '2026-09-22T00:00:00.000Z',
      actingThrough: null,
      actingSessionId: null,
    };
    const http = scriptedHttp({
      platform_status: () =>
        status({
          recentAudit: [
            base,
            {
              ...base,
              id: 'a-2',
              payload: { outcome: 'refused', refusal: { code: 'admin_agent_only', status: 403 } },
            },
            { ...base, id: 'a-3', payload: { outcome: 'refused' } },
          ],
        }),
    });
    renderPage(http);

    await screen.findByTestId('status-audit-list');
    const [ok, refused, noCode] = screen.getAllByTestId('status-audit-row');
    if (!ok || !refused || !noCode) throw new Error('three rows');
    expect(within(ok).queryByTestId('audit-refused')).toBeNull();
    expect(within(refused).getByTestId('audit-refused').textContent).toBe('被拦下');
    expect(within(refused).getByTestId('audit-refused-code').textContent).toBe('admin_agent_only');
    expect(within(noCode).getByTestId('audit-refused')).toBeTruthy();
    expect(within(noCode).queryByTestId('audit-refused-code')).toBeNull();
  });

  it('legacy 731: a recent change that changed nothing says 未改变; a changed or refused one does not', async () => {
    const base = {
      id: 'a-1',
      action: 'set_active_runtime_image',
      actorUserId: 'u-1',
      actorLogin: 'admin',
      resourceType: 'platform_settings',
      resourceId: null,
      payload: {},
      createdAt: '2026-09-22T00:00:00.000Z',
      actingThrough: null,
      actingSessionId: null,
    };
    const http = scriptedHttp({
      platform_status: () =>
        status({
          recentAudit: [
            base,
            { ...base, id: 'a-2', payload: { unchanged: true } },
            { ...base, id: 'a-3', payload: { outcome: 'refused', unchanged: true } },
          ],
        }),
    });
    renderPage(http);

    await screen.findByTestId('status-audit-list');
    const [changed, unchanged, refused] = screen.getAllByTestId('status-audit-row');
    if (!changed || !unchanged || !refused) throw new Error('three rows');
    expect(within(changed).queryByTestId('audit-unchanged')).toBeNull();
    expect(within(unchanged).getByTestId('audit-unchanged').textContent).toBe('未改变');
    expect(within(refused).queryByTestId('audit-unchanged')).toBeNull();
    expect(within(refused).getByTestId('audit-refused')).toBeTruthy();
  });

  it('a load error shows ErrorBanner with retry', async () => {
    const http = scriptedHttp({
      platform_status: () => Promise.reject(new Error('kernel unreachable')),
    });
    renderPage(http);
    const error = await screen.findByTestId('status-error');
    expect(error.textContent).toContain('kernel unreachable');
  });

  it('刷新', async () => {
    const http = scriptedHttp({ platform_status: () => status() });
    renderPage(http);
    await screen.findByTestId('status-health');
    const before = http.calls.filter((c) => c.name === 'platform_status').length;

    screen.getByTestId('status-refresh').click();

    await waitFor(() =>
      expect(http.calls.filter((c) => c.name === 'platform_status').length).toBeGreaterThan(before),
    );
  });

  describe('C-005 AT4d: the attachment parser and attachment processing', () => {
    const base = Date.now();
    const minutesAgo = (minutes: number) => new Date(base - minutes * 60_000).toISOString();
    const withParser = (parser: PlatformStatusWire['health'][number]) =>
      status({ health: [...status().health, parser] });
    const parserRow = () =>
      screen
        .getAllByTestId('status-health-entry')
        .find((entry) => entry.textContent?.includes('attachment-parser'));

    it('a parser that is down says documents still come in and wait', async () => {
      renderPage(
        scriptedHttp({
          platform_status: () =>
            withParser({
              service: 'attachment-parser',
              status: 'down',
              detail: 'did not answer its health check',
            }),
          platform_updates: () => platformUpdates(),
        }),
      );
      await screen.findByTestId('status-health');
      const row = parserRow();
      expect(row?.textContent).toContain('不可用');
      const note = within(row as HTMLElement).getByTestId('status-attachment-parser-note');
      expect(note.textContent).toContain('照常收下');
      expect(note.textContent).toContain('上传半小时后还没读的记为没读成');
      expect(note.textContent).toContain('等它恢复');
    });

    it('a parser not asked yet says when it will be; a healthy one adds nothing', async () => {
      renderPage(
        scriptedHttp({
          platform_status: () =>
            withParser({
              service: 'attachment-parser',
              status: 'unknown',
              detail: 'not probed yet',
            }),
          platform_updates: () => platformUpdates(),
        }),
      );
      await screen.findByTestId('status-health');
      expect(
        within(parserRow() as HTMLElement).getByTestId('status-attachment-parser-note').textContent,
      ).toContain('每 30 秒');
      cleanup();

      renderPage(
        scriptedHttp({
          platform_status: () => withParser({ service: 'attachment-parser', status: 'ok' }),
          platform_updates: () => platformUpdates(),
        }),
      );
      await screen.findByTestId('status-health');
      expect(parserRow()).toBeTruthy();
      expect(screen.queryByTestId('status-attachment-parser-note')).toBeNull();
    });

    it('attachment processing: before the first look, none waiting, and some waiting since when', async () => {
      renderPage(
        scriptedHttp({
          platform_status: () => status(),
          platform_updates: () => platformUpdates(),
        }),
      );
      const card = await screen.findByTestId('status-attachment-processing');
      expect(card.textContent).toContain('内核还没看过');
      expect(screen.queryByTestId('status-attachment-processing-facts')).toBeNull();
      cleanup();

      renderPage(
        scriptedHttp({
          platform_status: () =>
            status({
              attachmentProcessing: {
                processing: 0,
                oldestCreatedAt: null,
                observedAt: minutesAgo(0),
              },
            }),
          platform_updates: () => platformUpdates(),
        }),
      );
      expect((await screen.findByTestId('status-attachment-processing')).textContent).toContain(
        '没有在等着读的附件',
      );
      expect(screen.queryByTestId('status-attachment-processing-stuck-hint')).toBeNull();
      cleanup();

      renderPage(
        scriptedHttp({
          platform_status: () =>
            status({
              attachmentProcessing: {
                processing: 3,
                oldestCreatedAt: minutesAgo(5),
                observedAt: minutesAgo(0),
              },
            }),
          platform_updates: () => platformUpdates(),
        }),
      );
      const waiting = await screen.findByTestId('status-attachment-processing');
      expect(waiting.textContent).toContain('3 个附件在等着读');
      expect(waiting.textContent).toContain('最早的一个已经等了 5 分 00 秒');
      const facts = screen.getByTestId('status-attachment-processing-facts');
      expect(facts.textContent).toContain('上次查看');
      expect(facts.textContent).toContain('刚刚');
      // Both times come from the kernel, not the page's clock: the screenshot gate masks them.
      expect(facts.querySelectorAll('[data-volatile]')).toHaveLength(2);
      expect(screen.getByTestId('status-attachment-processing-stuck-hint').textContent).toContain(
        '个数一直不降',
      );
    });
  });

  describe('S10 U1: the update feed block', () => {
    it('fresh: a green chip, the times and the limit', async () => {
      const http = scriptedHttp({
        platform_status: () => status(),
        platform_updates: () => platformUpdates(),
      });
      renderPage(http);
      const block = await screen.findByTestId('status-update-feed');
      expect(block.textContent).toContain('正常');
      expect(block.textContent).toContain('48 小时以内');
      const chip = screen.getByTestId('status-update-feed-chip');
      expect(chip.getAttribute('data-status')).toBe('fresh');
      expect(chip.getAttribute('data-tone')).toBe('ok');
      const facts = screen.getByTestId('status-update-feed-facts').textContent ?? '';
      expect(facts).toContain('10-07');
      expect(facts).toContain('48 小时');
      expect(screen.getByTestId('status-update-feed-detail').textContent).toContain(
        'channel.json fetched',
      );
    });

    const cases = [
      {
        status: 'stale',
        cause: 'download',
        tone: 'warn',
        label: '已陈旧',
        text: 'update-feed 服务的日志',
      },
      { status: 'stale', cause: 'ci', tone: 'warn', label: '已陈旧', text: 'GitHub Actions' },
      {
        status: 'invalid',
        cause: null,
        tone: 'danger',
        label: '异常',
        text: '内核拒绝了下载到的版本记录',
      },
      {
        status: 'missing',
        cause: null,
        tone: 'neutral',
        label: '尚未取到',
        text: '还没有取到版本信息',
      },
    ] as const;
    for (const c of cases) {
      it(`${c.status}${c.cause ? ` (${c.cause})` : ''}: ${c.tone} chip "${c.label}" and what it means`, async () => {
        const missing = c.status === 'missing';
        const http = scriptedHttp({
          platform_status: () => status(),
          platform_updates: () =>
            platformUpdates({
              feedFreshness: feedFreshness({
                status: c.status,
                staleCause: c.cause,
                fetchedAt: missing || c.status === 'invalid' ? null : '2026-10-05T04:00:00.000Z',
                generatedAt: missing || c.status === 'invalid' ? null : '2026-10-05T03:00:00.000Z',
                detail: `detail for ${c.status}`,
              }),
            }),
        });
        renderPage(http);
        const block = await screen.findByTestId('status-update-feed');
        const chip = screen.getByTestId('status-update-feed-chip');
        expect(chip.getAttribute('data-status')).toBe(c.status);
        expect(chip.getAttribute('data-tone')).toBe(c.tone);
        expect(chip.textContent).toBe(c.label);
        expect(block.textContent).toContain(c.text);
        const facts = screen.getByTestId('status-update-feed-facts').textContent ?? '';
        if (missing || c.status === 'invalid') expect(facts).toContain('—');
        expect(screen.getByTestId('status-update-feed-detail').textContent).toBe(
          `detail for ${c.status}`,
        );
      });
    }

    it('a failing platform_updates read is contained to this block', async () => {
      const http = scriptedHttp({
        platform_status: () => status(),
        platform_updates: () => {
          throw new Error('boom');
        },
      });
      renderPage(http);
      expect(await screen.findByTestId('status-update-feed-error')).toBeTruthy();
      expect(screen.getByTestId('status-health')).toBeTruthy();
      expect(screen.getByTestId('status-backup')).toBeTruthy();
    });
  });
});
