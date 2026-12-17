import { describe, expect, it } from 'vitest';
import { MAX_WORKER_SPEC_TOKEN_BUDGET } from './goal-plan.js';
import {
  EgressDenyListSchema,
  EntryWorkerDefinitionContentSchema,
  MAX_DECLARED_TOKEN_BUDGET,
  WorkerWorkerDefinitionContentSchema,
  workerDefinitionContentSchemaFor,
} from './worker-definition.js';

describe('worker-definition content schemas', () => {
  describe('EntryWorkerDefinitionContentSchema', () => {
    it('accepts a minimal entry definition (no model, no egressDeny)', () => {
      const result = EntryWorkerDefinitionContentSchema.safeParse({
        systemPrompt: 'You are the entry agent.',
        capabilities: ['get_object', 'traverse'],
      });
      expect(result.success).toBe(true);
    });

    it('accepts model and egressDeny when present', () => {
      const result = EntryWorkerDefinitionContentSchema.safeParse({
        systemPrompt: 'You are the entry agent.',
        model: 'example-provider/example-model',
        capabilities: ['get_object'],
        egressDeny: ['blocked.example.com'],
      });
      expect(result.success).toBe(true);
    });

    it('rejects a missing systemPrompt', () => {
      const result = EntryWorkerDefinitionContentSchema.safeParse({ capabilities: [] });
      expect(result.success).toBe(false);
    });

    it('rejects a missing capabilities array', () => {
      const result = EntryWorkerDefinitionContentSchema.safeParse({ systemPrompt: 'hi' });
      expect(result.success).toBe(false);
    });

    it('rejects unknown extra fields (strict)', () => {
      const result = EntryWorkerDefinitionContentSchema.safeParse({
        systemPrompt: 'hi',
        capabilities: [],
        kind: 'entry',
      });
      expect(result.success).toBe(false);
    });

    it('rejects a worker-only field (skills) on an entry definition', () => {
      const result = EntryWorkerDefinitionContentSchema.safeParse({
        systemPrompt: 'hi',
        capabilities: [],
        skills: ['some-skill'],
      });
      expect(result.success).toBe(false);
    });
  });

  describe('WorkerWorkerDefinitionContentSchema', () => {
    it('accepts a minimal worker definition (no capabilities field)', () => {
      const result = WorkerWorkerDefinitionContentSchema.safeParse({
        systemPrompt: 'You are the ops-runner.',
      });
      expect(result.success).toBe(true);
    });

    it('accepts skills when present', () => {
      const result = WorkerWorkerDefinitionContentSchema.safeParse({
        systemPrompt: 'You are the ops-runner.',
        skills: ['diagnose-network'],
      });
      expect(result.success).toBe(true);
    });

    // S2.7: `capabilities`/`gates` are now valid (worker-scoped) fields — see this module's own
    // doc comment on WorkerWorkerDefinitionContentSchema ("the WorkerDefinition's own declared
    // needs").
    it('accepts capabilities and gates when present', () => {
      const result = WorkerWorkerDefinitionContentSchema.safeParse({
        systemPrompt: 'You are the ops-runner.',
        capabilities: ['get_object', 'assert_fact'],
        gates: ['gk-1'],
      });
      expect(result.success).toBe(true);
    });

    it('accepts name and description when present', () => {
      const result = WorkerWorkerDefinitionContentSchema.safeParse({
        systemPrompt: 'You are the ops-runner.',
        name: 'ops-runner',
        description: 'General-purpose ops worker.',
      });
      expect(result.success).toBe(true);
    });

    // feat/egress-definition-lists: egressDeny is no longer entry-only (design doc §7.9 applies a
    // WorkerDefinition's own allow/deny list to both entry sessions and WorkerRuns) — was
    // previously rejected here as an "entry-only field"; see worker-definition.ts's own doc
    // comment for the full rationale.
    it('accepts egressDeny when present', () => {
      const result = WorkerWorkerDefinitionContentSchema.safeParse({
        systemPrompt: 'hi',
        egressDeny: ['blocked.example.com'],
      });
      expect(result.success).toBe(true);
    });

    // Legacy 967 stage 4: the tokens one Task of it starts with — a whole number from 1 to the
    // bound a goal step's WorkerSpec has too; a Worker's only, never an entry definition's.
    it('accepts tokenBudget as a whole number from 1 to 10,000,000, on a worker only', () => {
      expect(MAX_DECLARED_TOKEN_BUDGET).toBe(10_000_000);
      expect(MAX_WORKER_SPEC_TOKEN_BUDGET).toBe(MAX_DECLARED_TOKEN_BUDGET);
      for (const tokenBudget of [1, 600_000, MAX_DECLARED_TOKEN_BUDGET]) {
        const result = WorkerWorkerDefinitionContentSchema.safeParse({
          systemPrompt: 'hi',
          tokenBudget,
        });
        expect(result.success && result.data.tokenBudget).toBe(tokenBudget);
      }
      for (const tokenBudget of [0, -1, 1.5, MAX_DECLARED_TOKEN_BUDGET + 1, '600000', null]) {
        expect(
          WorkerWorkerDefinitionContentSchema.safeParse({ systemPrompt: 'hi', tokenBudget })
            .success,
        ).toBe(false);
      }
      expect(
        EntryWorkerDefinitionContentSchema.safeParse({
          systemPrompt: 'hi',
          capabilities: [],
          tokenBudget: 600_000,
        }).success,
      ).toBe(false);
    });

    // S11 GO13: a Worker declares what input it expects and what it reports, in the one schema
    // language a step's outputSchema is written in.
    describe('inputSchema / outputSchema (S11 GO13)', () => {
      const report = {
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
      };

      it('accepts a contract either way, or both', () => {
        for (const contract of [
          { inputSchema: report },
          { outputSchema: report },
          { inputSchema: report, outputSchema: report },
        ]) {
          const result = WorkerWorkerDefinitionContentSchema.safeParse({
            systemPrompt: 'hi',
            ...contract,
          });
          expect(result.success).toBe(true);
        }
      });

      it('refuses a contract a step’s outputSchema would refuse, with the field in the path', () => {
        const refused = [
          { type: 'string' },
          { type: 'object', properties: { id: { type: 'string', pattern: '^a' } } },
          {
            type: 'object',
            properties: Object.fromEntries(
              Array.from({ length: 40 }, (_, index) => [
                `field${index}`,
                { type: 'string', description: 'd'.repeat(500) },
              ]),
            ),
          },
        ];
        for (const schema of refused) {
          for (const field of ['inputSchema', 'outputSchema'] as const) {
            const result = WorkerWorkerDefinitionContentSchema.safeParse({
              systemPrompt: 'hi',
              [field]: schema,
            });
            expect(result.success).toBe(false);
            expect(result.error?.issues[0]?.path[0]).toBe(field);
          }
        }
      });

      it('is a worker-only field: an entry definition refuses it', () => {
        for (const field of ['inputSchema', 'outputSchema']) {
          const result = EntryWorkerDefinitionContentSchema.safeParse({
            systemPrompt: 'hi',
            capabilities: [],
            [field]: report,
          });
          expect(result.success).toBe(false);
        }
      });
    });
  });

  // fix/egress-suffix-match: the documented `.suffix` form was a silent no-op in the egress proxy;
  // now it parses to the bare name, and anything the proxy could never match is refused.
  describe('EgressDenyListSchema (both kinds)', () => {
    it('parses a leading `.` or `*.` to the bare name (lower-cased, trailing root dot dropped)', () => {
      expect(
        EgressDenyListSchema.parse([
          '.internal.example',
          '*.Internal.Example.',
          'blocked.example.com',
          'intra',
        ]),
      ).toEqual(['internal.example', 'internal.example', 'blocked.example.com', 'intra']);
      // Always the canonical form, even for a doubled root dot (#515 review).
      expect(EgressDenyListSchema.parse(['x.example..', '.x.example.'])).toEqual([
        'x.example',
        'x.example',
      ]);
      expect(EgressDenyListSchema.safeParse(['x.example...']).success).toBe(false);
    });

    it.each([
      ['*', 'wildcards'],
      ['foo.*.example', 'wildcards'],
      ['..internal.example', 'starts with'],
      ['https://blocked.example.com', 'not a host name'],
      ['blocked.example.com:443', 'not a host name'],
      ['blocked.example.com/path', 'not a host name'],
      ['198.51.100.0/24', 'not a host name'],
      ['bad host.example', 'not a host name'],
      ['例え.jp', 'not a host name'],
      ['203.0.113.7', 'IP address'],
      ['2001:db8::1', 'IP address'],
      // Legacy 786: the bracketed form a URL writes is the same address.
      ['[2001:db8::1]', 'IP address'],
      ['[192.0.2.8]', 'not a host name'],
      ['.', 'empty'],
    ])('refuses %j with a reason naming the entry, on the field itself', (entry, reason) => {
      const result = EgressDenyListSchema.safeParse(['ok.example', entry]);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues).toHaveLength(1);
        expect(result.error.issues[0]?.path).toEqual([]);
        expect(result.error.issues[0]?.message).toContain(`"${entry}"`);
        expect(result.error.issues[0]?.message).toContain(reason);
      }
    });

    it('both content schemas use it: parsed output is canonical, a bad entry fails the definition', () => {
      const entry = EntryWorkerDefinitionContentSchema.safeParse({
        systemPrompt: 'hi',
        capabilities: [],
        egressDeny: ['.internal.example', '*.corp.example'],
      });
      expect(entry.success && entry.data.egressDeny).toEqual(['internal.example', 'corp.example']);
      const worker = WorkerWorkerDefinitionContentSchema.safeParse({
        systemPrompt: 'hi',
        egressDeny: ['.internal.example'],
      });
      expect(worker.success && worker.data.egressDeny).toEqual(['internal.example']);
      const bad = WorkerWorkerDefinitionContentSchema.safeParse({
        systemPrompt: 'hi',
        egressDeny: ['*.*.example'],
      });
      expect(bad.success).toBe(false);
      // The path a form keys its field errors by (packages/web catalog.ts fieldErrorsFromIssues).
      expect(bad.success ? null : bad.error.issues[0]?.path).toEqual(['egressDeny']);
    });
  });

  describe('workerDefinitionContentSchemaFor', () => {
    it('returns the entry schema for kind="entry"', () => {
      expect(workerDefinitionContentSchemaFor('entry')).toBe(EntryWorkerDefinitionContentSchema);
    });

    it('returns the worker schema for kind="worker"', () => {
      expect(workerDefinitionContentSchemaFor('worker')).toBe(WorkerWorkerDefinitionContentSchema);
    });
  });
});
