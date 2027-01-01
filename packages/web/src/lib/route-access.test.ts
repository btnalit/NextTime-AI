import { describe, expect, it } from 'vitest';
import { auditHref } from './audit.js';
import { auditHrefForNode } from './graph-route.js';
import { navHrefFor, roleMayOpen, routeRequirement } from './route-access.js';
import { hrefs } from './router.js';

describe('lib/route-access (#541 review N2)', () => {
  it('declares what the approvals, members, audit and platform routes need', () => {
    expect(routeRequirement(hrefs.approvals())).toEqual({ capability: 'list_pending' });
    expect(routeRequirement(hrefs.approval('ar-1'))).toEqual({ capability: 'list_pending' });
    expect(routeRequirement(hrefs.members())).toEqual({ capability: 'list_principals' });
    expect(routeRequirement(hrefs.notifications())).toEqual({ capability: 'list_notifications' });
    expect(routeRequirement(auditHref({ nodeId: 'n-1' }))).toEqual({ capability: 'audit_query' });
    expect(routeRequirement(auditHrefForNode('n-1'))).toEqual({ capability: 'audit_query' });
    expect(routeRequirement(hrefs.platformIntegrations())).toEqual({ platformAdmin: true });
    expect(routeRequirement(hrefs.platformModelsProvider('p'))).toEqual({ platformAdmin: true });
  });

  it('leaves every other route open to the workspace, and hrefs outside the hash router alone', () => {
    for (const href of [
      hrefs.chats(),
      hrefs.task('t'),
      hrefs.systems(),
      hrefs.catalog(),
      hrefs.models(),
    ]) {
      expect(routeRequirement(href), href).toBeUndefined();
    }
    expect(routeRequirement('/explorer/')).toBeUndefined();
  });

  it('opens a route to exactly the roles the kernel lets read its page', () => {
    expect(roleMayOpen('operator', hrefs.approval('ar-1'))).toBe(true);
    expect(roleMayOpen('member', hrefs.approval('ar-1'))).toBe(false);
    expect(roleMayOpen('operator', auditHrefForNode('n'))).toBe(false);
    expect(roleMayOpen('auditor', auditHrefForNode('n'))).toBe(true);
    expect(roleMayOpen('auditor', hrefs.members())).toBe(false);
    expect(roleMayOpen('member', hrefs.systems())).toBe(true);
  });

  it('C-017: a member opens their own requests and nothing else of 审批中心; an auditor neither', () => {
    for (const role of ['member', 'builder', 'operator', 'owner'] as const) {
      expect(roleMayOpen(role, hrefs.myActionRequests('ar-1')), role).toBe(true);
    }
    expect(roleMayOpen('auditor', hrefs.myActionRequests())).toBe(false);
    for (const tab of ['actions', 'checkpoints', 'proposals', 'requests'] as const) {
      expect(roleMayOpen('member', hrefs.approvalsTab(tab)), tab).toBe(false);
    }
    expect(hrefs.approvalsTab('mine', 'ar-1')).toBe(hrefs.myActionRequests('ar-1'));
  });

  it('a nav item leads each role to the part of its page it opens, or is not there', () => {
    const item = { href: hrefs.approvals(), memberHref: hrefs.myActionRequests() };
    expect(navHrefFor('operator', item)).toBe(item.href);
    expect(navHrefFor('member', item)).toBe(item.memberHref);
    expect(navHrefFor('auditor', item)).toBeNull();
    expect(navHrefFor('member', { href: hrefs.members() })).toBeNull();
  });
});
