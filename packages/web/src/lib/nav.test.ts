import { describe, expect, it } from 'vitest';
import type { Translate } from './i18n.js';
import {
  GOVERN_NAV,
  NAV_GROUPS,
  PLATFORM_NAV,
  SETTINGS_NAV,
  WORK_NAV,
  breadcrumbFor,
  surfaceOf,
} from './nav.js';

const ZH: Translate = (zh) => zh;
const EN: Translate = (_zh, en) => en;

describe('lib/nav', () => {
  it('NAV_GROUPS: the workspace console by what a person is doing, the platform shell in its own groups (refactor plan §4.2, §4.4)', () => {
    // Batch 1b (D7): 今天 and 对话 head the workspace console with no title.
    expect(NAV_GROUPS.filter((g) => g.surface === 'workspace').map((g) => g.titleZh)).toEqual([
      null,
      '工作',
      '审批',
      '能力',
      '管理',
    ]);
    expect(NAV_GROUPS.filter((g) => g.surface === 'platform').map((g) => g.titleZh)).toEqual([
      null,
      '租户',
      '接入与模型',
      '管理员智能体',
      '运行与维护',
      '设置与审计',
    ]);
    // Batch 2 (§4.3): 设置 is its own shell — five groups, each its own page.
    expect(
      NAV_GROUPS.filter((g) => g.surface === 'settings').flatMap((g) =>
        g.items.map((i) => i.label),
      ),
    ).toEqual(['账户', '外观', '我的智能体', '连接', '安全']);
  });

  it('every page is in exactly one group, and every page that was in the nav still is', () => {
    const sections = NAV_GROUPS.flatMap((g) => g.items.map((item) => item.section));
    expect(new Set(sections).size).toBe(sections.length);
    expect(new Set(sections)).toEqual(
      new Set(
        [...WORK_NAV, ...GOVERN_NAV, ...PLATFORM_NAV, ...SETTINGS_NAV].map((item) => item.section),
      ),
    );
  });

  it('surfaceOf: a platform page opens the platform shell, everything else the workspace console', () => {
    expect(surfaceOf('platformUsers')).toBe('platform');
    expect(surfaceOf('platformOverview')).toBe('platform');
    expect(surfaceOf('members')).toBe('workspace');
    expect(surfaceOf('chats')).toBe('workspace');
    expect(surfaceOf('agent')).toBe('settings');
    expect(surfaceOf('security')).toBe('settings');
  });

  it('breadcrumbFor resolves a page to [its group, its label]', () => {
    expect(breadcrumbFor('goals', ZH)).toEqual([{ label: '工作' }, { label: '目标' }]);
    expect(breadcrumbFor('approvals', ZH)).toEqual([{ label: '审批' }, { label: '待我审批' }]);
    expect(breadcrumbFor('catalog', ZH)).toEqual([{ label: '能力' }, { label: '能力目录' }]);
    expect(breadcrumbFor('packs', ZH)).toEqual([{ label: '能力' }, { label: '能力包' }]);
    expect(breadcrumbFor('packs', EN)).toEqual([{ label: 'Capabilities' }, { label: 'Packs' }]);
    expect(breadcrumbFor('members', ZH)).toEqual([{ label: '管理' }, { label: '成员与授权' }]);
    expect(breadcrumbFor('agent', ZH)).toEqual([{ label: '设置' }, { label: '我的智能体' }]);
    expect(breadcrumbFor('security', EN)).toEqual([{ label: 'Settings' }, { label: 'Security' }]);
    expect(breadcrumbFor('platformUsers', ZH)).toEqual([{ label: '租户' }, { label: '用户' }]);
    expect(breadcrumbFor('platformAudit', ZH)).toEqual([
      { label: '设置与审计' },
      { label: '平台审计' },
    ]);
  });

  it('a page opened from elsewhere than the nav is its own crumb: 通知 (C-036)', () => {
    expect(breadcrumbFor('notifications', ZH)).toEqual([{ label: '通知' }]);
    expect(breadcrumbFor('notifications', EN)).toEqual([{ label: 'Notifications' }]);
  });

  it('the workspace console’s untitled first group has no group crumb: 今天, 对话', () => {
    expect(breadcrumbFor('today', ZH)).toEqual([{ label: '今天' }]);
    expect(breadcrumbFor('chats', EN)).toEqual([{ label: 'Chats' }]);
  });

  it('a group without a title (概览) takes the platform shell’s name as its crumb', () => {
    expect(breadcrumbFor('platformOverview', ZH)).toEqual([
      { label: '平台管理' },
      { label: '概览' },
    ]);
    expect(breadcrumbFor('platformOverview', EN)).toEqual([
      { label: 'Platform admin' },
      { label: 'Overview' },
    ]);
  });

  it('breadcrumbFor follows the console language: the English console reads English crumbs (legacy 611)', () => {
    expect(breadcrumbFor('approvals', EN)).toEqual([{ label: 'Review' }, { label: 'Approvals' }]);
    expect(breadcrumbFor('catalog', EN)).toEqual([{ label: 'Capabilities' }, { label: 'Catalog' }]);
    expect(breadcrumbFor('platformSettings', EN)).toEqual([
      { label: 'Settings & audit' },
      { label: 'Platform settings' },
    ]);
  });

  it('group crumbs never carry an href (no group has a landing page of its own)', () => {
    for (const group of NAV_GROUPS) {
      for (const item of group.items) {
        const [groupCrumb] = breadcrumbFor(item.section, ZH);
        expect(groupCrumb?.href).toBeUndefined();
      }
    }
  });

  it('every NavItem in every group resolves to a non-empty breadcrumb', () => {
    for (const group of NAV_GROUPS) {
      const untitledWorkspace = group.surface === 'workspace' && group.titleZh === null;
      for (const item of group.items) {
        expect(breadcrumbFor(item.section, ZH)).toHaveLength(untitledWorkspace ? 1 : 2);
      }
    }
  });
});
