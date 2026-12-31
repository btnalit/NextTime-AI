import { DRAFT_CHECK_LIMITS } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  SKILLS_MARKER,
  SKILL_PROMPT_MAX_CHARS,
  fitsInPromptAfter,
  placeSkillsInPrompt,
} from './skill-prompt.js';

const mount = (name: string, text: string) => ({ name, files: { 'SKILL.md': text } });

describe('placeSkillsInPrompt (legacy 1238)', () => {
  it('puts each Skill’s whole file after the prompt, in mount order', () => {
    const { systemPrompt, placements } = placeSkillsInPrompt('You diagnose.', [
      mount('triage', 'Read the logs first.\n'),
      mount('report', 'Name one cause.\n'),
    ]);
    expect(placements).toEqual(['in_prompt', 'in_prompt']);
    expect(systemPrompt?.startsWith(`You diagnose.\n\n${SKILLS_MARKER}\n\n`)).toBe(true);
    expect(systemPrompt).toContain(
      '<skill name="triage">\nRead the logs first.\n</skill>\n\n<skill name="report">\nName one cause.\n</skill>',
    );
    expect(systemPrompt).toContain('there is no need to open its file');
    expect(systemPrompt).not.toContain('no room');
  });

  it('leaves out whole a Skill that does not fit, names it, and still places a later one that does', () => {
    const long = 'x'.repeat(SKILL_PROMPT_MAX_CHARS);
    const { systemPrompt, placements } = placeSkillsInPrompt('You diagnose.', [
      mount('short', 'Look twice.'),
      mount('long', long),
      mount('last', 'Say so.'),
    ]);
    expect(placements).toEqual(['in_prompt', 'over_limit', 'in_prompt']);
    expect(systemPrompt).not.toContain('xx');
    expect(systemPrompt).toContain('read its SKILL.md: long.');
    // Exactly at the limit fits; one character more does not.
    const atLimit = placeSkillsInPrompt('p', [mount('long', long)]);
    expect(atLimit.placements).toEqual(['in_prompt']);
    expect(atLimit.systemPrompt?.includes(`>\n${long}\n</skill>`)).toBe(true);
    expect(placeSkillsInPrompt('p', [mount('long', `${long}x`)]).placements).toEqual([
      'over_limit',
    ]);
  });

  it('changes nothing without a Skill, and without a prompt places nothing', () => {
    expect(placeSkillsInPrompt('p', [])).toEqual({ systemPrompt: 'p', placements: [] });
    expect(placeSkillsInPrompt(undefined, [mount('a', 'text')])).toEqual({
      systemPrompt: undefined,
      placements: [],
    });
  });

  it('fits the longest draft an evaluation accepts, by itself', () => {
    const skill = {
      name: 'a',
      description: 'b',
      markdown: 'x'.repeat(DRAFT_CHECK_LIMITS.maxChars),
    };
    expect(fitsInPromptAfter([], skill)).toBe(true);
    expect(fitsInPromptAfter([skill], skill)).toBe(false);
  });
});
