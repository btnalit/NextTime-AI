import { describe, expect, it } from 'vitest';
import { entryCeilingCapabilities, scopeCapabilityCount } from './entry-ceiling.js';

describe('lib/entry-ceiling', () => {
  it('offers what an entry agent uses for goals: proposing one and reading its own (S11 GO5c), none of the operations', () => {
    const names = entryCeilingCapabilities().map((capability) => capability.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'propose_goal',
        'get_goal',
        'list_goals',
        'get_goal_revision',
        'list_goal_unresolved_actions',
        'find_goal_precedents',
      ]),
    );
    for (const operation of ['confirm_goal', 'pause_goal', 'revise_goal', 'cancel_goal']) {
      expect(names).not.toContain(operation);
    }
  });

  it('offers nothing only an admin agent calls (S11 AA2, AA3b)', () => {
    const names = entryCeilingCapabilities().map((capability) => capability.name);
    expect(names).not.toContain('propose_admin_proposal');
    expect(names.some((name) => name.startsWith('platform_state_'))).toBe(false);
  });

  // #2044 UX: the kernel drops these from any Handle, so a scope of only them could do nothing.
  it('offers nothing only a person may do', () => {
    const ceiling = entryCeilingCapabilities();
    expect(ceiling.filter((capability) => capability.channel !== 'handle')).toEqual([]);
    const names = ceiling.map((capability) => capability.name);
    for (const name of [
      'propose_gate_address_change',
      'propose_entry_template_upgrade',
      'propose_definition_from_combination',
    ]) {
      expect(names).not.toContain(name);
    }
  });

  it('offers the reads of a person’s own scheduled tasks, attachments and draft verdicts', () => {
    expect(entryCeilingCapabilities().map((capability) => capability.name)).toEqual(
      expect.arrayContaining([
        'report_tool_calls',
        'get_skill_draft_verdicts',
        'list_triggers',
        'get_trigger',
        'list_trigger_runs',
        'list_chat_attachments',
        'get_attachment',
        'read_attachment',
      ]),
    );
  });

  it('counts an answered scope as the form does, without the gate placeholder', () => {
    const names = entryCeilingCapabilities().map((capability) => capability.name);
    expect(scopeCapabilityCount([...names, '<gate>.<op>'])).toBe(names.length);
  });
});
