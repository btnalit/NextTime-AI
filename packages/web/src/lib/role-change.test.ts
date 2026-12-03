import { describe, expect, it } from 'vitest';
import { roleChangeTier, roleGains, roleLosses } from './role-change.js';

const t = <T>(zh: T, _en: T): T => zh;

describe('roleChangeTier (design review P1-8)', () => {
  it('a service credential made owner is irreversible, a person made owner is medium', () => {
    expect(roleChangeTier('service', 'member', 'owner', false)).toBe('irreversible');
    expect(roleChangeTier('human', 'member', 'owner', false)).toBe('medium');
  });

  it('a move up a rank asks first; down or sideways does not', () => {
    expect(roleChangeTier('human', 'auditor', 'member', false)).toBe('medium');
    expect(roleChangeTier('human', 'member', 'operator', false)).toBe('medium');
    expect(roleChangeTier('human', 'operator', 'builder', false)).toBe('direct');
    expect(roleChangeTier('human', 'owner', 'member', false)).toBe('direct');
    expect(roleChangeTier('human', 'member', 'member', false)).toBe('direct');
  });

  it('making anyone but an owner auditor asks first: it opens the workspace’s audit reads', () => {
    expect(roleChangeTier('human', 'member', 'auditor', false)).toBe('medium');
    expect(roleChangeTier('human', 'builder', 'auditor', false)).toBe('medium');
    expect(roleChangeTier('service', 'operator', 'auditor', false)).toBe('medium');
    expect(roleChangeTier('human', 'owner', 'auditor', false)).toBe('direct');
  });

  it('changing your own role always asks first', () => {
    expect(roleChangeTier('human', 'owner', 'builder', true)).toBe('medium');
  });
});

describe('roleGains / roleLosses', () => {
  it('lists only what the new role adds', () => {
    expect(roleGains('operator', 'owner', t)).not.toContain('批准或驳回动作请求');
    expect(roleGains('operator', 'owner', t)).toContain('修改授权、策略、配额与系统接入');
    expect(roleGains('auditor', 'member', t)).toEqual(['用已授权的系统，申请接入新系统']);
    expect(roleGains('member', 'auditor', t)).toEqual([
      '查看整个工作区的审计记录，导出溯源，回放过程（只读）',
    ]);
    expect(roleLosses('member', 'auditor', t)).toEqual(['用已授权的系统，申请接入新系统']);
  });

  it('a sideways move gains one thing and loses another', () => {
    expect(roleGains('operator', 'builder', t)).toEqual([
      '在能力目录里提议、发布和下线 Operation、Worker、Skill 与流程定义',
    ]);
    expect(roleLosses('operator', 'builder', t)).toEqual([
      '批准或驳回动作请求',
      '查看授权、策略和配额',
    ]);
  });
});
