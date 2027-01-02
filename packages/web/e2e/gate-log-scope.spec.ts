import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { ADMIN_INITIAL_PASSWORD, ADMIN_LOGIN, loginAsAdmin } from './lib/auth.js';
import { expect, test } from './lib/test.js';

/**
 * Which of the platform's services a docker gate may read the log of (legacy 1164), set by a
 * platform administrator on the gate instance's page. The e2e stack runs no docker gate, so the
 * test announces an instance of its own the way a packaged gate does (`E2E_ANNOUNCE_GATE_CMD`), and
 * once more without the field, which is what a gate from before the list sends. What the gate does
 * with the list is checked on a real one: `journey-log-scope` (scripts/lib/accept-s2-journeys.sh).
 */

const ANNOUNCE_CMD = process.env.E2E_ANNOUNCE_GATE_CMD;
const GATE_ID = `ci-log-scope-${Date.now().toString(36)}`;

/** One heartbeat of `GATE_ID`; `services`: what it reports it may be asked the log of. */
function announce(services: readonly string[] | undefined): void {
  expect(ANNOUNCE_CMD, 'E2E_ANNOUNCE_GATE_CMD (.github/workflows/e2e.yml)').toBeTruthy();
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'gate-log-scope-')), 'announce.json');
  writeFileSync(
    file,
    JSON.stringify({
      gateId: GATE_ID,
      connector: 'docker',
      transportKind: 'http',
      target: 'docker',
      endpoint: 'http://127.0.0.1:3',
      displayName: GATE_ID,
      operations: [],
      ...(services ? { logScope: { kind: 'compose_service', available: services } } : {}),
    }),
  );
  execFileSync('sh', [ANNOUNCE_CMD as string, file], { timeout: 60_000 });
}

/** The section, on the instance's page as it opens from its address. */
async function openSection(page: Page): Promise<Locator> {
  await page.goto('/');
  await page.goto(`/#/platform/integrations/${GATE_ID}`);
  const section = page.getByTestId('gate-log-scope');
  await expect(section).toBeVisible({ timeout: 15_000 });
  return section;
}

test.skip(
  !ADMIN_LOGIN || !ADMIN_INITIAL_PASSWORD,
  'set WEB_E2E_BASE_URL, WEB_E2E_ADMIN_LOGIN and WEB_E2E_ADMIN_INITIAL_PASSWORD to run this suite (see README.md)',
);

test('admin: names the platform services whose log may be read; a gate from before the list is said not to keep to it', async ({
  page,
}) => {
  test.slow();
  announce(['kernel', 'postgres']);
  await loginAsAdmin(page);

  // Nobody set it: none can be read, and the page says so.
  let section = await openSection(page);
  await expect(section.getByTestId('gate-log-scope-unset')).toContainText(
    '平台服务的日志现在都读不到',
  );
  await section.getByRole('checkbox', { name: 'kernel' }).check();
  await expect(section.getByTestId('gate-log-scope-state')).toHaveText('日志将读得到：kernel。');
  await section.getByRole('button', { name: '保存可读日志的服务' }).click();
  await expect(section.getByTestId('gate-log-scope-state')).toHaveText(
    '现在：1 个服务的日志读得到。',
    { timeout: 15_000 },
  );

  // It is the platform's, not the page's: the same after opening it again.
  section = await openSection(page);
  await expect(section.getByRole('checkbox', { name: 'kernel' })).toBeChecked();
  await expect(section.getByRole('checkbox', { name: 'postgres' })).not.toBeChecked();
  await expect(section.getByTestId('gate-log-scope-unset')).toHaveCount(0);

  // The gate put back to a version that checks no list: said, and the name can only come off.
  announce(undefined);
  section = await openSection(page);
  await expect(section.getByTestId('gate-log-scope-unchecked')).toContainText(
    '这个门的版本还不按名单限制日志',
  );
  await section.getByRole('checkbox', { name: 'kernel 这个门的版本还不检查它' }).uncheck();
  await section.getByRole('button', { name: '保存可读日志的服务' }).click();
  await expect(section.getByRole('checkbox')).toHaveCount(0, { timeout: 15_000 });
});
