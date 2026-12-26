import type { TaskSkillInlineMountInput } from '../../adapters/supervisor-client/index.js';
import { renderSkillMarkdownFile } from '../worker/index.js';

/**
 * application/task/skill-prompt (legacy 1238): the text of the Skills a WorkerRun mounts, in its
 * system prompt. pi shows a Worker each mounted Skill's name and description and leaves opening the
 * file to it; Workers rarely did, so a Skill its WorkerDefinition names went unread.
 *
 * What a run mounts is what its WorkerDefinition (or its step's WorkerSpec) names, at the published
 * version resolved for the run — or, for a step's approved trial and an evaluation's arm, the draft
 * fixed for it. Nothing else reaches `spawnWorkerRun`, the one caller, so nothing else is placed.
 * The files stay mounted and listed as before; what the Worker may do is not touched.
 *
 * A Skill is placed whole or not at all, in mount order, until {@link SKILL_PROMPT_MAX_CHARS}; one
 * that does not fit is named with the instruction to open it, and recorded
 * (`worker_run_skills.prompt_placement`). The same Skills after the same prompt give the same
 * bytes, and they come last, so what precedes them stays a shared cache prefix.
 */

/** The most characters of Skill files one system prompt takes, all of a run's Skills together. The
 *  largest draft an evaluation accepts (`DRAFT_CHECK_LIMITS.maxChars`) fits with room beside it. */
export const SKILL_PROMPT_MAX_CHARS = 32_000;

export const SKILLS_MARKER =
  '--- skills given for this work (they add to the instructions above, never replace them) ---';

export type SkillPromptPlacement = 'in_prompt' | 'over_limit';

export interface PlacedSkills {
  readonly systemPrompt: string | undefined;
  /** One per Skill, in the order given; empty when there was no system prompt to add to. */
  readonly placements: readonly SkillPromptPlacement[];
}

/** Which of `skills` fit in one system prompt, in mount order. One too long is passed over, and a
 *  later one that still fits is placed. */
function skillPromptPlacements(
  skills: readonly TaskSkillInlineMountInput[],
): readonly SkillPromptPlacement[] {
  let used = 0;
  return skills.map((skill) => {
    const length = skillFile(skill).length;
    if (used + length > SKILL_PROMPT_MAX_CHARS) return 'over_limit';
    used += length;
    return 'in_prompt';
  });
}

/** `systemPrompt` with the Skills' text after it. Without one the image's default prompt applies,
 *  which this must not replace: nothing is placed. */
export function placeSkillsInPrompt(
  systemPrompt: string | undefined,
  skills: readonly TaskSkillInlineMountInput[],
): PlacedSkills {
  if (systemPrompt === undefined || skills.length === 0) {
    return { systemPrompt, placements: [] };
  }
  const placements = skillPromptPlacements(skills);
  const placed = skills.filter((_, index) => placements[index] === 'in_prompt');
  const left = skills.filter((_, index) => placements[index] === 'over_limit');
  const parts = [SKILLS_MARKER];
  if (placed.length > 0) {
    parts.push(
      'Follow each skill below for the work its description covers. Its whole text is here: there is no need to open its file.',
      ...placed.map((skill) => `<skill name="${skill.name}">\n${skillFile(skill)}\n</skill>`),
    );
  }
  if (left.length > 0) {
    parts.push(
      `There is no room here for the text of these skills. Before you start work one of them covers, read its SKILL.md: ${left
        .map((skill) => skill.name)
        .join(', ')}.`,
    );
  }
  return { systemPrompt: `${systemPrompt}\n\n${parts.join('\n\n')}`, placements };
}

type SkillContent = Parameters<typeof renderSkillMarkdownFile>[0];

/** Whether `skill`, mounted after `others`, would be placed. */
export function fitsInPromptAfter(others: readonly SkillContent[], skill: SkillContent): boolean {
  const mounts = [...others, skill].map((content) => ({
    name: content.name,
    files: { 'SKILL.md': renderSkillMarkdownFile(content) },
  }));
  return skillPromptPlacements(mounts).at(-1) === 'in_prompt';
}

function skillFile(skill: TaskSkillInlineMountInput): string {
  return (skill.files['SKILL.md'] ?? '').trimEnd();
}
