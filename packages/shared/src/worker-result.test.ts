import { describe, expect, it } from 'vitest';
import { HUMAN_ATTESTATION_EVIDENCE_KIND } from './enums.js';
import { SKILL_NAME_MAX_LENGTH } from './skill.js';
import {
  ARTIFACT_CONTENT_MAX_CHARS,
  MAX_ARTIFACTS_PER_CONTRACT,
  UNFINISHED_ITEM_MAX_CHARS,
  UNFINISHED_MAX_ITEMS,
  WorkerResultArtifactSchema,
  WorkerResultContractSchema,
  WorkerResultEvidenceSchema,
} from './worker-result.js';

/**
 * worker-result.test: S8 W5-A (leftover 74) — the `artifacts[].content` addition (durable text
 * content inlined in the contract, since the in-container `path` stops resolving to anything once
 * the WorkerRun's container exits) and its size/count caps.
 */
describe('WorkerResultArtifactSchema', () => {
  it('accepts a path-only artifact (content omitted — binary, or the Worker chose not to inline it)', () => {
    const result = WorkerResultArtifactSchema.safeParse({ path: '/workspace/report.md' });
    expect(result.success).toBe(true);
  });

  it('accepts a path + inlined content + description', () => {
    const result = WorkerResultArtifactSchema.safeParse({
      path: '/workspace/report.md',
      description: 'inventory report',
      content: '# Report\n\nfindings...',
    });
    expect(result.success).toBe(true);
  });

  it('rejects content over ARTIFACT_CONTENT_MAX_CHARS', () => {
    const result = WorkerResultArtifactSchema.safeParse({
      path: '/workspace/report.md',
      content: 'x'.repeat(ARTIFACT_CONTENT_MAX_CHARS + 1),
    });
    expect(result.success).toBe(false);
  });

  it('accepts content exactly at the cap', () => {
    const result = WorkerResultArtifactSchema.safeParse({
      path: '/workspace/report.md',
      content: 'x'.repeat(ARTIFACT_CONTENT_MAX_CHARS),
    });
    expect(result.success).toBe(true);
  });
});

describe('WorkerResultContractSchema — artifacts array cap', () => {
  function contractWithArtifacts(count: number) {
    return {
      summary: 'ok',
      artifacts: Array.from({ length: count }, (_, i) => ({ path: `/workspace/f${i}.md` })),
    };
  }

  it('accepts up to MAX_ARTIFACTS_PER_CONTRACT artifacts', () => {
    const result = WorkerResultContractSchema.safeParse(
      contractWithArtifacts(MAX_ARTIFACTS_PER_CONTRACT),
    );
    expect(result.success).toBe(true);
  });

  it('rejects one artifact over MAX_ARTIFACTS_PER_CONTRACT', () => {
    const result = WorkerResultContractSchema.safeParse(
      contractWithArtifacts(MAX_ARTIFACTS_PER_CONTRACT + 1),
    );
    expect(result.success).toBe(false);
  });
});

// Legacy 309: a Worker's proposedSkill is a new Skill's draft — its name takes propose_skill's cap
// for a new Skill (the length publishing holds it to), refused with the whole report as any other
// contract problem.
describe('WorkerResultContractSchema — proposedSkill name cap', () => {
  const report = (name: string) => ({
    summary: 'ok',
    proposedSkill: { name, description: 'd', markdown: '# Steps' },
  });

  it('accepts a name of SKILL_NAME_MAX_LENGTH', () => {
    expect(
      WorkerResultContractSchema.safeParse(report('s'.repeat(SKILL_NAME_MAX_LENGTH))).success,
    ).toBe(true);
  });

  it('refuses one character more, at proposedSkill.name', () => {
    const result = WorkerResultContractSchema.safeParse(
      report('s'.repeat(SKILL_NAME_MAX_LENGTH + 1)),
    );
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['proposedSkill', 'name']);
  });
});

// STATUS leftover 89: `human_attestation` is a person's own confirmation (`attest_fact`) — a
// Worker's machine evidence may never carry that kind.
describe('WorkerResultEvidenceSchema — reserved human_attestation kind', () => {
  it('accepts a machine evidence kind', () => {
    const result = WorkerResultEvidenceSchema.safeParse({
      kind: 'command_output',
      content: { stdout: 'ok' },
    });
    expect(result.success).toBe(true);
  });

  it('refuses the reserved kind, and so the whole contract', () => {
    const entry = { kind: HUMAN_ATTESTATION_EVIDENCE_KIND, content: { note: 'trust me' } };
    const single = WorkerResultEvidenceSchema.safeParse(entry);
    expect(single.success).toBe(false);
    expect(single.error?.issues[0]?.message).toMatch(/reserved/);
    const contract = WorkerResultContractSchema.safeParse({ summary: 'ok', evidence: [entry] });
    expect(contract.success).toBe(false);
  });
});

describe('WorkerResultContractSchema — unfinished (legacy 967 stage 3, W3-1)', () => {
  it('takes what is still to do as a list of items, and leaves it out when there is none', () => {
    const items = ['check the second region', 'compare with last month'];
    const parsed = WorkerResultContractSchema.safeParse({
      summary: 'half done',
      unfinished: items,
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.unfinished).toEqual(items);
    expect(WorkerResultContractSchema.safeParse({ summary: 'done' }).data?.unfinished).toBe(
      undefined,
    );
  });

  it('takes up to UNFINISHED_MAX_ITEMS items of up to UNFINISHED_ITEM_MAX_CHARS characters', () => {
    const full = Array.from({ length: UNFINISHED_MAX_ITEMS }, () =>
      'x'.repeat(UNFINISHED_ITEM_MAX_CHARS),
    );
    expect(WorkerResultContractSchema.safeParse({ summary: 's', unfinished: full }).success).toBe(
      true,
    );
  });

  it('refuses one item more, one character more, or an empty item, at unfinished', () => {
    for (const unfinished of [
      Array.from({ length: UNFINISHED_MAX_ITEMS + 1 }, () => 'item'),
      ['x'.repeat(UNFINISHED_ITEM_MAX_CHARS + 1)],
      [''],
    ]) {
      const parsed = WorkerResultContractSchema.safeParse({ summary: 's', unfinished });
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.path[0]).toBe('unfinished');
    }
  });
});
