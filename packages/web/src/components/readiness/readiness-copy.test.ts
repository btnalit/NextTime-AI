import {
  ExecutionReadinessMissingCodeSchema,
  GateUnreachableReasonSchema,
  ROLE_VALUES,
  getCapability,
  roleMayUseCapability,
} from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import type { Translate } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import {
  type ReadinessReader,
  gateDownText,
  gateReasonAsk,
  gateReasonHref,
  gateReasonLink,
  gateReasonText,
  missingAsk,
  missingCauseText,
  missingLinkHref,
  missingLinkLabel,
  refusalKind,
  refusalKindsOf,
} from './readiness-copy.js';

const t: Translate = (zh) => zh;

/** The capability behind each fix, written out here independently of `readiness-copy.ts` so a
 *  wrong mapping there fails this test (#541 review R1). `null`: nobody in the workspace can. */
const MISSING_FIX: Record<string, string | null> = {
  no_enabled_gate: 'request_connection',
  no_grant: 'grant_capability',
  excluded_by_policy: 'set_agent_policy',
  no_published_worker: 'publish_worker_definition',
  no_worker_gate: 'publish_worker_definition',
  excluded_by_profile: 'set_agent_profile',
  disabled_by_platform: null,
  // #538: the link opens the system's drawer, which says whose step it is — any reader may open it.
  definition_mismatch: 'get_gatekeeper',
  // Legacy 675: likewise — the drawer says when and why, and that a platform administrator lifts it.
  suspended_by_platform: 'get_gatekeeper',
  // C-011: an owner reconnects it, in the drawer the link opens.
  detached: 'reattach_gatekeeper',
};

const GATE_REASON_FIX: Record<string, string | null> = {
  not_granted: 'grant_capability',
  excluded_by_policy: 'set_agent_policy',
  no_published_operation: 'publish_operation',
  no_worker: 'publish_worker_definition',
  excluded_by_profile: 'set_agent_profile',
  disabled_by_platform: null,
  // Said on the system's own row (no link); no one to ask from here.
  definition_mismatch: null,
  suspended_by_platform: null,
  detached: null,
};

/** What the kernel would authorize: the role predicate, plus `set_agent_profile`'s own rule — a
 *  member edits only their own profile, and only when the policy allows it. */
function kernelAllows(
  capability: string | null,
  role: (typeof ROLE_VALUES)[number],
  memberCanEditProfile: boolean,
): boolean {
  if (capability === null) return false;
  if (!roleMayUseCapability(role, getCapability(capability))) return false;
  if (capability === 'set_agent_profile' && role !== 'owner') return memberCanEditProfile;
  return true;
}

describe('readiness fix links follow the kernel authorization (#541 review R1)', () => {
  it('maps every code to a capability the registry knows', () => {
    for (const capability of [...Object.values(MISSING_FIX), ...Object.values(GATE_REASON_FIX)]) {
      if (capability !== null) expect(getCapability(capability), capability).toBeDefined();
    }
    expect(Object.keys(MISSING_FIX).sort()).toEqual(
      [...ExecutionReadinessMissingCodeSchema.options].sort(),
    );
    expect(Object.keys(GATE_REASON_FIX).sort()).toEqual(
      [...GateUnreachableReasonSchema.options].sort(),
    );
  });

  for (const memberCanEditProfile of [true, false]) {
    it(`missing[] links: every code × role (memberCanEditProfile ${memberCanEditProfile})`, () => {
      for (const code of ExecutionReadinessMissingCodeSchema.options) {
        for (const role of ROLE_VALUES) {
          const reader: ReadinessReader = { role, memberCanEditProfile };
          const allowed = kernelAllows(MISSING_FIX[code] ?? null, role, memberCanEditProfile);
          const label = `${code} / ${role}`;
          expect(missingLinkHref({ code }, reader) !== undefined, label).toBe(allowed);
          // A reader with no link is told who to ask — unless nobody in the workspace can fix it.
          const ask = missingAsk({ code }, reader, t);
          expect(ask === undefined, label).toBe(allowed || MISSING_FIX[code] === null);
        }
      }
    });

    it(`gate reasons about the reader: every reason × role (memberCanEditProfile ${memberCanEditProfile})`, () => {
      for (const reason of GateUnreachableReasonSchema.options) {
        for (const role of ROLE_VALUES) {
          const reader: ReadinessReader = { role, memberCanEditProfile };
          const allowed = kernelAllows(GATE_REASON_FIX[reason] ?? null, role, memberCanEditProfile);
          expect(gateReasonHref(reason, reader) !== undefined, `${reason} / ${role}`).toBe(allowed);
        }
      }
    });
  }

  it('a member whose policy forbids editing 我的智能体 is told to ask an owner, not sent there', () => {
    const reader: ReadinessReader = { role: 'member', memberCanEditProfile: false };
    expect(missingLinkHref({ code: 'excluded_by_profile' }, reader)).toBeUndefined();
    expect(missingAsk({ code: 'excluded_by_profile' }, reader, t)).toContain('工作区所有者');
    expect(
      missingLinkHref(
        { code: 'excluded_by_profile' },
        { role: 'owner', memberCanEditProfile: false },
      ),
    ).toBe(hrefs.agent());
  });

  it('another member’s own 我的智能体 setting gets no link to the reader’s page (review R2)', () => {
    for (const role of ROLE_VALUES) {
      const reader: ReadinessReader = { role, memberCanEditProfile: true };
      expect(gateReasonHref('excluded_by_profile', reader, 'them'), role).toBeUndefined();
      expect(gateReasonAsk('excluded_by_profile', reader, t, 'them'), role).toBe(
        '要这位成员自己重新勾选。',
      );
    }
    // Their grant is still the owner's to make, on the reader's own access page.
    expect(gateReasonHref('not_granted', { role: 'owner' }, 'them')).toBe(hrefs.access());
  });

  it('an unknown role or policy keeps the link; the page it opens says what this role cannot do', () => {
    expect(missingLinkHref({ code: 'no_grant' }, { role: null })).toBe(hrefs.access());
    expect(missingLinkHref({ code: 'excluded_by_profile' }, { role: 'member' })).toBe(
      hrefs.agent(),
    );
  });

  it('no Worker published: an owner is sent to install ops-base, a builder to the 「Worker」 tab (UX acceptance of #679 P3-4)', () => {
    const item = { code: 'no_published_worker' } as const;
    expect(missingLinkHref(item, { role: 'owner' })).toBe(hrefs.catalog('packs', 'ops-base'));
    expect(missingLinkLabel(item, t, { role: 'owner' })).toMatch(/^去安装\s+ops-base$/);
    expect(missingAsk(item, { role: 'owner' }, t)).toBeUndefined();
    expect(missingLinkHref(item, { role: 'builder' })).toBe(hrefs.catalog('workers'));
    expect(missingLinkLabel(item, t, { role: 'builder' })).toBe('去能力目录');
    expect(missingAsk(item, { role: 'builder' }, t)).toBeUndefined();
    expect(missingLinkHref(item, { role: 'member' })).toBeUndefined();
    expect(missingAsk(item, { role: 'member' }, t)).toBeDefined();
    expect(missingCauseText(item, new Map(), t)).toMatch(/安装能力包\s+ops-base/);
  });

  it('never links to the page the reader is already on', () => {
    expect(
      missingLinkHref({ code: 'no_grant' }, { role: 'owner', currentHref: hrefs.access() }),
    ).toBeUndefined();
  });
});

describe('legacy 675: a gate the platform suspended', () => {
  it('names the suspension and who lifts it, never the connector deny list', () => {
    const names = new Map([['g-1', '库存']]);
    const cause = missingCauseText({ code: 'suspended_by_platform', gateId: 'g-1' }, names, t);
    expect(cause).toBe(
      '平台管理员暂停了门「库存」，对它的每次调用都被拒绝。工作区里解除不了，要请平台管理员恢复。',
    );
    expect(cause).not.toContain('平台 · 集成');
    const reason = gateReasonText('suspended_by_platform', t);
    expect(reason).toContain('门被平台暂停');
    expect(reason).toContain('平台管理员恢复');
    expect(reason).not.toContain('平台 · 集成');
    // About another member: the same sentence — it says nothing about "you".
    expect(gateReasonText('suspended_by_platform', t, 'them')).toBe(reason);
  });

  it('links to the gate’s details where a gate is named apart from its page, and asks no one', () => {
    for (const role of ROLE_VALUES) {
      const reader: ReadinessReader = { role, memberCanEditProfile: true };
      expect(missingLinkHref({ code: 'suspended_by_platform', gateId: 'g-1' }, reader), role).toBe(
        hrefs.gatekeeper('g-1'),
      );
      expect(gateReasonHref('suspended_by_platform', reader, 'me', 'g-1'), role).toBe(
        hrefs.gatekeeper('g-1'),
      );
      // The system's own row and drawer pass no gate: no link to where the reader already is.
      expect(gateReasonHref('suspended_by_platform', reader), role).toBeUndefined();
      expect(gateReasonAsk('suspended_by_platform', reader, t), role).toBeUndefined();
    }
    expect(missingLinkLabel({ code: 'suspended_by_platform', gateId: 'g-1' }, t)).toBe(
      '看暂停原因',
    );
    expect(gateReasonLink('suspended_by_platform', t)).toBe('看暂停原因');
    expect(
      gateReasonHref(
        'suspended_by_platform',
        { role: 'owner', currentHref: hrefs.gatekeeper('g-1') },
        'me',
        'g-1',
      ),
    ).toBeUndefined();
  });
});

describe('C-011: a gate the workspace disconnected', () => {
  it('says who cut it off and that a Worker still uses it, and sends the owner to reconnect it', () => {
    const names = new Map([['g-1', '库存']]);
    const item = { code: 'detached' as const, gateId: 'g-1' };
    expect(missingCauseText(item, names, t)).toBe(
      '工作区已断开「库存」，但还有 Worker 在用它，对它的每次调用都被拒绝。',
    );
    expect(missingCauseText({ code: 'detached' }, names, t)).toContain('工作区断开了一个系统');
    expect(gateReasonText('detached', t)).toContain('工作区已断开这个系统');
    expect(missingLinkHref(item, { role: 'owner' })).toBe(hrefs.gatekeeper('g-1'));
    expect(gateReasonHref('detached', { role: 'owner' }, 'me', 'g-1')).toBe(
      hrefs.gatekeeper('g-1'),
    );
    expect(missingLinkLabel(item, t)).toBe('去重新接回');
    expect(gateReasonLink('detached', t)).toBe('去重新接回');
    // Only an owner reconnects it: anyone else is told whom to ask, not sent to a button they lack.
    for (const role of ROLE_VALUES.filter((value) => value !== 'owner')) {
      const reader: ReadinessReader = { role, memberCanEditProfile: true };
      expect(missingLinkHref(item, reader), role).toBeUndefined();
      expect(gateReasonAsk('detached', reader, t), role).toContain('所有者');
    }
  });
});

describe('legacy 253 / 872: a gate that is down, about the reader or another member', () => {
  it('says calls fail now and that the access comes back with the gate, for whose agent and how', () => {
    expect(gateDownText('unreachable', 'direct', t)).toBe(
      '门现在没有回应，调用它会失败；门恢复后，你的智能体照常可以直接调用它。',
    );
    expect(gateDownText('unauthorized', 'via_worker', t)).toBe(
      '门拒绝了平台调用它用的凭据，调用它会失败；凭据对上后，你的智能体照常可以委派 Worker 用它。',
    );
    expect(gateDownText('unreachable', 'via_worker', t, 'them')).toBe(
      '门现在没有回应，调用它会失败；门恢复后，这位成员的智能体照常可以委派 Worker 用它。',
    );
    expect(gateDownText('unauthorized', 'direct', t, 'them')).not.toContain('你');
  });
});

describe('legacy 301: definition_mismatch copy says what the refused Operations have in common', () => {
  const changed = { operation: 'stock.get', awaiting: 'platform_adoption' as const };
  const dropped = { ...changed, operation: 'orders.cancel', droppedByGate: true as const };

  it('classifies a gate’s refused Operations', () => {
    expect(refusalKind([])).toBe('changed');
    expect(refusalKind([changed])).toBe('changed');
    expect(refusalKind([dropped])).toBe('dropped');
    expect(refusalKind([changed, dropped])).toBe('mixed');
  });

  it('the readiness strip’s cause line names a dropped gate as no longer providing them', () => {
    const kinds = refusalKindsOf([
      { gateId: 'g-dropped', definitionMismatch: [dropped] },
      { gateId: 'g-mixed', definitionMismatch: [changed, dropped] },
      { gateId: 'g-changed', definitionMismatch: [changed] },
    ]);
    const names = new Map([
      ['g-dropped', '库存'],
      ['g-mixed', '订单'],
      ['g-changed', '工单'],
    ]);
    const cause = (gateId: string) =>
      missingCauseText({ code: 'definition_mismatch', gateId }, names, t, kinds);
    expect(cause('g-dropped')).toBe(
      '门「库存」已不再提供其中一些已发布的操作，对它们的调用正被拒绝。',
    );
    expect(cause('g-mixed')).toContain('已不再提供其中一些已发布的操作，另一些运行的定义');
    expect(cause('g-changed')).toBe(
      '门「工单」运行的定义和已发布的不一样，对其中的操作调用正被拒绝。',
    );
  });
});
