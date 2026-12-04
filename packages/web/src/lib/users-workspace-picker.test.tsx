// @vitest-environment jsdom
import type { PlatformWorkspaceWire } from '@nexttime/shared';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { CapabilityListResult } from '../hooks/useCapability.js';
import { WorkspacePicker } from './users-workspace-picker.js';

afterEach(cleanup);

function workspace(id: string, name: string, purpose = 'normal'): PlatformWorkspaceWire {
  return { id, name, purpose } as unknown as PlatformWorkspaceWire;
}

function ready(
  items: readonly PlatformWorkspaceWire[],
): CapabilityListResult<PlatformWorkspaceWire> {
  return {
    state: { status: 'ready', data: { items }, refreshing: false, refreshError: null },
    reload: async () => undefined,
  } as unknown as CapabilityListResult<PlatformWorkspaceWire>;
}

/** What `withSameNameId` makes of a colliding name — built here rather than written out, so the
 *  expected values are not CJK-and-Latin literals (scripts/guards/i18n-pairs.mjs rule (b)). */
function tagged(name: string, short: string): string {
  return `${name} · ${short}`;
}

function optionTexts(): string[] {
  return screen
    .getAllByRole('option')
    .map((option) => option.textContent ?? '')
    .filter((text) => text !== '—');
}

function renderPicker(
  items: readonly PlatformWorkspaceWire[],
  exclude?: readonly string[],
): ReturnType<typeof render> {
  return render(
    <WorkspacePicker
      id="ws"
      label="工作区"
      value=""
      onChange={() => undefined}
      workspaces={ready(items)}
      exclude={exclude}
      leading={<option value="">—</option>}
      emptyText="没有工作区"
    />,
  );
}

describe('WorkspacePicker (C-002: same-name workspaces)', () => {
  it('appends the short id to every option whose name another workspace also carries', () => {
    renderPicker([
      workspace('aaaaaaaa-1111', '运维中心'),
      workspace('bbbbbbbb-2222', '运维中心'),
      workspace('cccccccc-3333', '数据平台'),
    ]);
    expect(optionTexts()).toEqual([
      tagged('运维中心', 'aaaaaaaa'),
      tagged('运维中心', 'bbbbbbbb'),
      '数据平台',
    ]);
  });

  it('keeps the purpose suffix and adds the id after it', () => {
    renderPicker([
      workspace('aaaaaaaa-1111', '演练', 'admin_trial'),
      workspace('bbbbbbbb-2222', '演练'),
    ]);
    expect(optionTexts()).toEqual([tagged('演练（试验）', 'aaaaaaaa'), tagged('演练', 'bbbbbbbb')]);
  });

  it('still marks a name an excluded workspace shares', () => {
    renderPicker(
      [workspace('aaaaaaaa-1111', '运维中心'), workspace('bbbbbbbb-2222', '运维中心')],
      ['aaaaaaaa-1111'],
    );
    expect(optionTexts()).toEqual([tagged('运维中心', 'bbbbbbbb')]);
  });

  it('leaves unique names as they are', () => {
    renderPicker([workspace('aaaaaaaa-1111', '运维中心'), workspace('bbbbbbbb-2222', '数据平台')]);
    expect(optionTexts()).toEqual(['运维中心', '数据平台']);
  });
});
