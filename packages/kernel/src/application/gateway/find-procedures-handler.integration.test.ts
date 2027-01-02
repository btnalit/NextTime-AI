import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type OutputSchema,
  type ProcedureStep,
  type ProposeProcedureContent,
  getCapability,
} from '@nexttime/shared';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  proposeProcedure,
  proposeWorkerDefinition,
  publishProcedure,
  publishWorkerDefinition,
} from '../worker/index.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway/find-procedures-handler.integration.test: DB-gated (real Postgres; auto-skip
 * without DATABASE_URL) — what a result of `find_procedures` tells the agent of a Procedure (legacy
 * 1175): whether a goal can be made from it, its steps and its parameters schema. Which Procedures
 * a caller finds is application/task/find-procedures.integration.test.ts; the outcome hint is
 * get-procedure-stats-handler.integration.test.ts.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

/** Synthetic — `.gitleaks.toml` allows fixtures spelled out from the alphabet. */
const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';

const SITE: OutputSchema = {
  type: 'object',
  properties: { site: { type: 'string', minLength: 1 } },
  required: ['site'],
  additionalProperties: false,
};

interface Found {
  readonly procedureId: string;
  readonly makesGoal: boolean;
  readonly steps?: readonly ProcedureStep[];
  readonly stepsOmitted?: true;
}

describe.runIf(DATABASE_URL !== undefined)(
  'find_procedures: what a result says of the Procedure (legacy 1175, integration, real Postgres)',
  () => {
    let pool: Pool;
    const workspaceId = randomUUID();
    const ownerId = randomUUID();
    let definitionId: string;
    let agent: ResolvedCaller;

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [
            workspaceId,
            'find-procedures-handler',
          ]);
          await client.query(
            "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'owner', 'owner')",
            [workspaceId, ownerId],
          );
        },
        { skipRoleSwitch: true },
      );
      definitionId = await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          const draft = await proposeWorkerDefinition(client, workspaceId, ownerId, {
            origin: 'human',
            kind: 'worker',
            definition: { systemPrompt: 'A plain worker needing no gate access.' },
          });
          await publishWorkerDefinition(client, workspaceId, ownerId, {
            definitionId: draft.id,
            version: draft.version,
          });
          return draft.id;
        },
      );
      const now = Math.floor(Date.now() / 1000);
      agent = {
        channel: 'handle',
        claims: {
          ws: workspaceId,
          sid: randomUUID(),
          obo: ownerId,
          scope: { capabilities: ['find_procedures', 'get_object'], resources: {} },
          jti: randomUUID(),
          iat: now,
          exp: now + 600,
        },
      };
    });

    afterAll(async () => {
      await pool.end();
    });

    /** Publishes a Procedure of `content` whose name carries `need` — it and the description also
     *  what is `said` — as an internal caller. */
    async function publish(
      need: string,
      {
        said = '',
        ...content
      }: Pick<ProposeProcedureContent, 'steps' | 'parameters'> & {
        said?: string;
      },
    ): Promise<string> {
      return withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
        const draft = await proposeProcedure(client, workspaceId, ownerId, {
          origin: 'human',
          name: `${need} ${randomUUID()}${said}`,
          description: `A Procedure under test.${said}`,
          ...content,
        });
        await publishProcedure(client, workspaceId, ownerId, draft.id);
        return draft.id;
      });
    }

    const oneNeed = () => `steps${randomUUID().replace(/-/g, '')}`;

    async function find(need: string): Promise<Map<string, Found>> {
      const answer = await dispatchCapability({ pool }, agent, 'find_procedures', { need });
      const { items } = getCapability('find_procedures')?.resultSchema?.parse(answer) as {
        items: Found[];
      };
      return new Map(items.map((item) => [item.procedureId, item]));
    }

    it('one of worker and verify steps makes a goal, and says what a goal made from it takes', async () => {
      const need = oneNeed();
      const steps: ProposeProcedureContent['steps'] = [
        {
          kind: 'worker',
          definitionId,
          version: 1,
          key: 'check',
          description: 'Reads the certificate of the site.',
          input: { task: 'Read the certificate.' },
          bindings: [{ to: 'site', from: '$params', path: 'site' }],
        },
        { kind: 'verify', description: 'The certificate is valid for 30 days.' },
      ];
      const id = await publish(need, { steps, parameters: SITE });
      expect((await find(need)).get(id)).toEqual({
        procedureId: id,
        version: 1,
        name: expect.stringContaining(need),
        description: 'A Procedure under test.',
        outcomes: { achieved: 0, total: 0 },
        makesGoal: true,
        steps,
        parameters: SITE,
      });
    });

    it('one with an approval step makes a goal; one of checks alone makes none, and its steps say how to follow it', async () => {
      const need = oneNeed();
      const asks: ProposeProcedureContent['steps'] = [
        { kind: 'worker', definitionId, version: 1, input: { task: 'Draft the notice.' } },
        { kind: 'approval', description: 'The site owner agrees to the notice.' },
      ];
      const checks: ProposeProcedureContent['steps'] = [
        { kind: 'approval', description: 'The site owner agrees to the notice.' },
        { kind: 'verify', description: 'The notice is up.' },
      ];
      const goal = await publish(need, { steps: asks });
      const byHand = await publish(need, { steps: checks });
      const found = await find(need);
      expect(found.get(goal)).toMatchObject({ makesGoal: true, steps: asks, parameters: null });
      expect(found.get(byHand)).toMatchObject({ makesGoal: false, steps: checks });
    });

    it('a suspected credential in the name, the description, the steps or the parameters schema is masked', async () => {
      const need = oneNeed();
      const id = await publish(need, {
        said: ` api_key=${FAKE}`,
        steps: [
          {
            kind: 'worker',
            definitionId,
            version: 1,
            description: `Send Bearer ${FAKE} along.`,
            input: { task: 'Sign in.', password: 'plain-words' },
          },
          { kind: 'approval', description: `Ask with api_key=${FAKE}` },
        ],
        parameters: {
          type: 'object',
          properties: { password: { type: 'string', enum: ['plain-words'] } },
        },
      });
      const found = (await find(need)).get(id);
      expect(JSON.stringify(found)).not.toContain(FAKE);
      expect(JSON.stringify(found)).not.toContain('plain-words');
      expect(found).toMatchObject({
        name: expect.stringMatching(/ api_key=\[redacted\]$/),
        description: 'A Procedure under test. api_key=[redacted]',
        steps: [
          {
            kind: 'worker',
            description: 'Send Bearer [redacted] along.',
            input: { task: 'Sign in.', password: '[redacted]' },
          },
          { kind: 'approval', description: 'Ask with api_key=[redacted]' },
        ],
        parameters: { properties: { password: { type: 'string', enum: ['[redacted]'] } } },
      });
    });

    it('one too long for a plan makes no goal, and the others of the answer still come', async () => {
      const need = oneNeed();
      const work = { kind: 'worker', definitionId, version: 1 } as const;
      const steps: ProposeProcedureContent['steps'] = [
        work,
        { kind: 'verify', description: 'x'.repeat(2_001) },
      ];
      const tooLong = await publish(need, { steps });
      const other = await publish(need, { steps: [work] });
      const found = await find(need);
      expect(found.get(tooLong)).toMatchObject({ makesGoal: false, steps });
      expect(found.get(other)).toMatchObject({ makesGoal: true, steps: [work] });
    });

    it('one whose steps do not fit still says what a goal made from it takes', async () => {
      const need = oneNeed();
      const id = await publish(need, {
        steps: Array.from({ length: 9 }, () => ({
          kind: 'worker',
          definitionId,
          version: 1,
          description: 'x'.repeat(2_000),
        })),
        parameters: SITE,
      });
      const found = (await find(need)).get(id);
      expect(found).toMatchObject({ makesGoal: true, parameters: SITE, stepsOmitted: true });
      expect(found).not.toHaveProperty('steps');
    });

    it('steps that do not fit the answer are left out whole, and the result says so', async () => {
      const need = oneNeed();
      const long = (chars: number): ProposeProcedureContent['steps'] => [
        { kind: 'approval', description: 'x'.repeat(chars) },
      ];
      const tooLong = await publish(need, { steps: long(16_000) });
      const tooLongWhole = await publish(need, {
        steps: long(16_000),
        parameters: { type: 'object', description: 'x'.repeat(16_000) },
      });
      const short = await Promise.all([1, 2, 3].map(() => publish(need, { steps: long(7_000) })));
      const found = await find(need);
      expect(found.get(tooLong)).toMatchObject({ makesGoal: false, stepsOmitted: true });
      expect(found.get(tooLong)).not.toHaveProperty('steps');
      expect(found.get(tooLong)).toHaveProperty('parameters', null);
      expect(found.get(tooLongWhole)).toMatchObject({ stepsOmitted: true });
      expect(found.get(tooLongWhole)).not.toHaveProperty('steps');
      expect(found.get(tooLongWhole)).not.toHaveProperty('parameters');
      // Two of the three fit together; which two is the results' own order.
      const shown = short.map((id) => found.get(id)).filter((item) => item?.steps !== undefined);
      expect(shown).toHaveLength(2);
      for (const item of shown) {
        expect(item?.steps).toEqual(long(7_000));
        expect(item).not.toHaveProperty('stepsOmitted');
      }
      expect(short.filter((id) => found.get(id)?.stepsOmitted === true)).toHaveLength(1);
    });
  },
);
