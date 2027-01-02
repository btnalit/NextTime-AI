import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { gateObservationContent } from '../task/gate-observation.js';
import {
  RAW_SECRET_SCRUB_AUDIT_ACTION,
  comparedTables,
  scrubRawSecrets,
} from './scrub-raw-secrets.js';

/**
 * application/platform/scrub-raw-secrets.integration.test: DB-gated (real Postgres; auto-skip
 * without DATABASE_URL). Seeds, in a workspace of its own, the rows STATUS legacy 183–187 left
 * behind — an agent Turn's report, an agent's Decision, a stored tool-call record, a Task input, a
 * connection target, a Gatekeeper endpoint and the platform's copy of it (core 0045's
 * `workspace_self_connections`), a Gatekeeper's name and the ConnectedSystems beside gates (legacy
 * 384: two whose names differ only in a credential, one whose cut name another already holds), two
 * audit rows, Worker gate call Observations kept as the gate sent the result (legacy 817) — plus
 * their clean or out-of-scope neighbours,
 * then: a dry run writes nothing; an executing run rewrites exactly the copies people read,
 * leaves the counted rows (and every neighbour) as they were, and writes one unattributed audit row
 * that names no value; a second run rewrites nothing of this workspace.
 *
 * The scrub reads the whole database, and other test files run alongside: assertions are about the
 * seeded rows, and the counts only bound from below.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

/** Synthetic, Handle-shaped (`.gitleaks.toml` allows this signature segment). */
const HANDLE = 'eyJhbGciOiJFZERTQSJ9.eyJ3cyI6IndzMSIsIm9ibyI6InAxIn0.c2lnbmF0dXJlLWJ5dGVzLWhlcmU';
/** Synthetic — spelled out from the alphabet, which `.gitleaks.toml` allows. */
const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
/** No value pattern knows it: only a field name gives it away. */
const PLAIN = 'hunter2-plain-word';
/** 43 base64url characters standing alone: a platform API key's shape, and as much a base64url
 *  SHA-256 digest's (legacy 168 review). Synthetic — spelled out from the alphabet. */
const KEY_SHAPE = 'FAKE0123456789abcdefghijklmnopqrstuvwxyzXYZ';

describe.runIf(DATABASE_URL !== undefined)(
  'scrubRawSecrets (integration, real Postgres) — legacy 183–187 rows written before the fix',
  () => {
    let pool: Pool;
    const workspaceId = randomUUID();
    const ownerId = randomUUID();
    const ids = {
      turn: randomUUID(),
      // A Turn whose only key shape is in its `decisions` list.
      decisionsOnlyTurn: randomUUID(),
      approvalActivity: randomUUID(),
      agentDecision: randomUUID(),
      approvalDecision: randomUUID(),
      chat: randomUUID(),
      toolMessage: randomUUID(),
      cleanToolMessage: randomUUID(),
      identityToolMessage: randomUUID(),
      workerRun: randomUUID(),
      task: randomUUID(),
      connectionRequest: randomUUID(),
      // Legacy 375: a self connection's landing Activity, its target copied as typed.
      landingActivity: randomUUID(),
      cleanLandingActivity: randomUUID(),
      // Same metadata on another Activity kind: not the landing copy this rewrites.
      otherActivity: randomUUID(),
      gatekeeper: randomUUID(),
      cleanGatekeeper: randomUUID(),
      // Legacy 384: two systems named after the same address with different credentials, one
      // whose cut name the clean one below already holds.
      systemA: randomUUID(),
      systemB: randomUUID(),
      systemHeld: randomUUID(),
      systemClean: randomUUID(),
      observed: randomUUID(),
      fact: randomUUID(),
      completeAudit: randomUUID(),
      failAudit: randomUUID(),
      scrubbedAudit: randomUUID(),
      // Platform catalog rows, keyed on a gate id rather than a uuid.
      gateWithTarget: `scrub-target-${randomUUID().slice(0, 8)}`,
      gateWithManifest: `scrub-manifest-${randomUUID().slice(0, 8)}`,
      // Legacy 817: Worker gate call Observations, from one WorkerRun Source.
      workerRunSource: randomUUID(),
      gateCallRaw: randomUUID(),
      gateCallRawCut: randomUUID(),
      gateCallKept: randomUUID(),
      gateCallKeptCut: randomUUID(),
      gateCallClean: randomUUID(),
      // The same raw content on an Activity of another kind: not a Worker's gate call.
      otherObservation: randomUUID(),
    };
    const turnMetadata = {
      // `--password`: a quoted value written with \" as releases before legacy 918 split it.
      summary: `ran env: CAPABILITY_HANDLE=${HANDLE}; digest ${KEY_SHAPE}; --password [redacted]"${PLAIN}\\"`,
      decisions: [
        `use PGPASSWORD=${FAKE}`,
        'keep the plain one',
        `pin ${KEY_SHAPE}`,
        // A quoted value written with \" as releases before legacy 918 split it.
        `ran sh -c "export API_TOKEN=[redacted]"${PLAIN}\\""`,
        // Review #501 on #1575: a JSON body inside a string, and a value inside one twice over.
        `posted payload={\\"password\\":\\"${PLAIN}\\"}`,
        `logged "cmd": "export API_TOKEN=[redacted]"${PLAIN}\\\\\\""`,
        // Legacy 921: tool output cut short inside a quoted value, which no rule read as one.
        `read {"user":"bob","password": "${PLAIN} and the rest`,
        // Legacy 937: a quoted value hidden to its closing quote, the rest of its word kept.
        `set TOKEN="[redacted]"${PLAIN} first`,
      ],
      model: 'm',
    };
    const decisionsOnlyMetadata = { decisions: ['keep it', `pin ${KEY_SHAPE}`], model: 'm' };
    const toolContent = {
      kind: 'tool_call',
      text: 'some_tool',
      toolCallId: 'call_1',
      name: 'some_tool',
      outcome: 'done',
      args: { text: '{"password":"[redacted]"}', totalChars: 30, truncated: false },
      result: {
        // `cmd`: a quoted value as releases before legacy 916 split it (`\` taken for the value).
        text: `{\n  "user": "bob",\n  "password": "${PLAIN}",\n  "note": "token=${FAKE}",\n  "cmd": "export API_TOKEN=[redacted]"${PLAIN}\\" && run",\n  "x": "${KEY_SHAPE}"\n}`,
        totalChars: 70,
        truncated: false,
      },
      redactedValues: 1,
      startedAt: null,
      endedAt: null,
    };
    const cleanToolContent = {
      ...toolContent,
      toolCallId: 'call_2',
      result: { text: 'ok', totalChars: 2, truncated: false },
    };
    // A record `toolCallRecordIdentities` counts (legacy 1239).
    const identityContent = {
      ...cleanToolContent,
      text: `tool password=${FAKE}`,
      toolCallId: `call password=${FAKE}`,
      name: `tool password=${FAKE}`,
    };
    const taskInput = { job: 'migrate', db: { password: PLAIN } };
    const landingMetadata = {
      kind: 'http',
      target: `https://grafana.example.invalid/d?sig=${FAKE}`,
    };
    // Legacy 817: as a row written before legacy 237 kept a gate's result — whole, or its JSON cut
    // to text — and as one written now keeps it.
    const gateRows = Array.from({ length: 200 }, (_, index) => ({
      host: `h-${index}`,
      note: 'an ordinary inventory row with nothing secret in it',
    }));
    const gateCall = {
      gatekeeperId: randomUUID(),
      gateName: 'g',
      operation: 'op',
      mode: 'observe' as const,
    };
    const rawResult = { hosts: ['h1'], database: { user: 'app', password: PLAIN } };
    const rawCutText = JSON.stringify({ secrets: { user: 'svc', value: PLAIN }, rows: gateRows });
    const gateContents = {
      gateCallRaw: { ...gateCall, status: 'ok', payload: rawResult, truncated: false },
      gateCallRawCut: {
        ...gateCall,
        status: 'ok',
        payload: `${rawCutText.slice(0, 8_000)}… [${rawCutText.length - 8_000} more characters omitted]`,
        truncated: true,
      },
      gateCallKept: gateObservationContent({ ...gateCall, status: 'ok', payload: rawResult }),
      gateCallKeptCut: gateObservationContent({
        ...gateCall,
        status: 'ok',
        payload: { credentials: { value: PLAIN }, rows: gateRows },
      }),
      gateCallClean: { ...gateCall, status: 'ok', payload: { hosts: ['h1'] }, truncated: false },
      otherObservation: { ...gateCall, status: 'ok', payload: rawResult, truncated: false },
    };

    function admin<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, {
        skipRoleSwitch: true,
      });
    }

    async function snapshot() {
      return admin(async (client) => {
        const one = async (sql: string, params: unknown[]) =>
          (await client.query(sql, params)).rows[0];
        return {
          turn: (
            await one('select metadata from activities where workspace_id = $1 and id = $2', [
              workspaceId,
              ids.turn,
            ])
          )?.metadata,
          decisionsOnlyTurn: (
            await one('select metadata from activities where workspace_id = $1 and id = $2', [
              workspaceId,
              ids.decisionsOnlyTurn,
            ])
          )?.metadata,
          agentDecision: (
            await one('select summary from decisions where workspace_id = $1 and id = $2', [
              workspaceId,
              ids.agentDecision,
            ])
          )?.summary,
          approvalDecision: (
            await one('select summary from decisions where workspace_id = $1 and id = $2', [
              workspaceId,
              ids.approvalDecision,
            ])
          )?.summary,
          tool: (
            await one('select content from chat_messages where workspace_id = $1 and id = $2', [
              workspaceId,
              ids.toolMessage,
            ])
          )?.content,
          cleanTool: (
            await one('select content from chat_messages where workspace_id = $1 and id = $2', [
              workspaceId,
              ids.cleanToolMessage,
            ])
          )?.content,
          identityTool: (
            await one('select content from chat_messages where workspace_id = $1 and id = $2', [
              workspaceId,
              ids.identityToolMessage,
            ])
          )?.content,
          workerTools: (
            await client.query(
              `select tool_call_id, sequence, content from worker_run_tool_calls
                where workspace_id = $1 order by sequence`,
              [workspaceId],
            )
          ).rows,
          task: (
            await one('select input from tasks where workspace_id = $1 and id = $2', [
              workspaceId,
              ids.task,
            ])
          )?.input,
          target: (
            await one(
              'select target from connection_requests where workspace_id = $1 and id = $2',
              [workspaceId, ids.connectionRequest],
            )
          )?.target,
          landings: (
            await client.query(
              'select id, metadata from activities where workspace_id = $1 and id = any($2::uuid[]) order by id',
              [workspaceId, [ids.landingActivity, ids.cleanLandingActivity, ids.otherActivity]],
            )
          ).rows,
          gatekeeper: (
            await one('select properties from objects where workspace_id = $1 and id = $2', [
              workspaceId,
              ids.gatekeeper,
            ])
          )?.properties,
          observed: (
            await one('select properties from objects where workspace_id = $1 and id = $2', [
              workspaceId,
              ids.observed,
            ])
          )?.properties,
          fact: (
            await one('select properties from links where workspace_id = $1 and id = $2', [
              workspaceId,
              ids.fact,
            ])
          )?.properties,
          systems: (
            await client.query(
              `select id, identity_key, properties from objects
                where workspace_id = $1 and object_type = 'ConnectedSystem' order by id`,
              [workspaceId],
            )
          ).rows,
          selfConnections: (
            await client.query(
              `select gatekeeper_object_id, target, endpoint from workspace_self_connections
                where workspace_id = $1 order by gatekeeper_object_id`,
              [workspaceId],
            )
          ).rows,
          gates: (
            await client.query(
              'select gate_id, target, definition from gate_instances where gate_id = any($1::text[]) order by gate_id',
              [[ids.gateWithTarget, ids.gateWithManifest]],
            )
          ).rows,
          audits: (
            await client.query(
              'select id, payload from audit_records where workspace_id = $1 and id = any($2::uuid[]) order by id',
              [workspaceId, [ids.completeAudit, ids.failAudit, ids.scrubbedAudit]],
            )
          ).rows,
          observations: (
            await client.query(
              'select id, content from observations where workspace_id = $1 order by id',
              [workspaceId],
            )
          ).rows,
        };
      });
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      await admin(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'scrub-raw-secrets-test',
        ]);
        await client.query(
          `insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'owner', 'owner')`,
          [workspaceId, ownerId],
        );
        await client.query(
          'insert into chats (workspace_id, id, owner_principal_id) values ($1, $2, $3)',
          [workspaceId, ids.chat, ownerId],
        );
        await client.query(
          `insert into activities (workspace_id, id, kind, chat_id, sequence, status, metadata, started_by)
           values ($1, $2, 'agent_turn', $3, 1, 'completed', $4::jsonb, $5)`,
          [workspaceId, ids.turn, ids.chat, JSON.stringify(turnMetadata), ownerId],
        );
        await client.query(
          `insert into activities (workspace_id, id, kind, chat_id, sequence, status, metadata, started_by)
           values ($1, $2, 'agent_turn', $3, 2, 'completed', $4::jsonb, $5)`,
          [
            workspaceId,
            ids.decisionsOnlyTurn,
            ids.chat,
            JSON.stringify(decisionsOnlyMetadata),
            ownerId,
          ],
        );
        await client.query(
          `insert into activities (workspace_id, id, kind, status, started_by)
           values ($1, $2, 'approval_decision', 'completed', $3)`,
          [workspaceId, ids.approvalActivity, ownerId],
        );
        await client.query(
          `insert into decisions (workspace_id, id, activity_id, summary) values
             ($1, $2, $3, $4), ($1, $5, $6, $7)`,
          [
            workspaceId,
            ids.agentDecision,
            ids.turn,
            `rotate it, key ${KEY_SHAPE}; the old one was PGPASSWORD=${FAKE} and before that --password [redacted]"${PLAIN}\\"`,
            ids.approvalDecision,
            ids.approvalActivity,
            `approved; PGPASSWORD=${FAKE}`,
          ],
        );
        await client.query(
          `insert into chat_messages (workspace_id, id, chat_id, turn_id, role, content, sequence) values
             ($1, $2, $3, $4, 'tool', $5::jsonb, 1), ($1, $6, $3, $4, 'tool', $7::jsonb, 2),
             ($1, $8, $3, $4, 'tool', $9::jsonb, 3)`,
          [
            workspaceId,
            ids.toolMessage,
            ids.chat,
            ids.turn,
            JSON.stringify(toolContent),
            ids.cleanToolMessage,
            JSON.stringify(cleanToolContent),
            ids.identityToolMessage,
            JSON.stringify(identityContent),
          ],
        );
        await client.query(
          `insert into tasks (workspace_id, id, status, on_behalf_of, worker_definition_id, worker_definition_version, input)
           values ($1, $2, 'completed', $3, $4, 1, $5::jsonb)`,
          [workspaceId, ids.task, ownerId, randomUUID(), JSON.stringify(taskInput)],
        );
        const runSession = await client.query<{ id: string }>(
          `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, 'worker_run', $2, 'closed') returning id`,
          [workspaceId, ownerId],
        );
        await client.query(
          `insert into worker_runs (id, workspace_id, status, task_id, session_id, started_at)
           values ($1, $2, 'terminated', $3, $4, now())`,
          [ids.workerRun, workspaceId, ids.task, runSession.rows[0]?.id],
        );
        await client.query(
          `insert into worker_run_tool_calls
             (workspace_id, worker_run_id, tool_call_id, sequence, content)
           select $1, $2, content ->> 'toolCallId', sequence, content
             from jsonb_array_elements($3::jsonb) with ordinality as calls (content, sequence)`,
          [
            workspaceId,
            ids.workerRun,
            JSON.stringify([
              // More than a dry run's batch: a window of rows begins inside the run.
              ...[1, 2, 3, 4, 5].map((n) => ({
                ...identityContent,
                toolCallId: `${n} ${identityContent.toolCallId}`,
              })),
              cleanToolContent,
            ]),
          ],
        );
        await client.query(
          `insert into connection_requests (workspace_id, id, kind, target, requested_by)
           values ($1, $2, 'http', $3, $4)`,
          [
            workspaceId,
            ids.connectionRequest,
            `https://ops:${FAKE}@grafana.example.invalid`,
            ownerId,
          ],
        );
        await client.query(
          `insert into activities (workspace_id, id, kind, status, metadata, started_by) values
             ($1, $2, 'governance.create_connection', 'completed', $3::jsonb, $5),
             ($1, $4, 'governance.create_connection', 'completed', $6::jsonb, $5),
             ($1, $7, 'test.other_kind', 'completed', $3::jsonb, $5)`,
          [
            workspaceId,
            ids.landingActivity,
            JSON.stringify(landingMetadata),
            ids.cleanLandingActivity,
            ownerId,
            JSON.stringify({ kind: 'ssh', target: 'ssh://deploy@db-1.example.invalid' }),
            ids.otherActivity,
          ],
        );
        await client.query(
          `insert into objects (workspace_id, id, object_type, properties) values ($1, $2, 'Gatekeeper', $3::jsonb)`,
          [
            workspaceId,
            ids.gatekeeper,
            JSON.stringify({
              transportKind: 'http',
              target: 'grafana',
              name: `https://ops:${FAKE}@grafana.example.invalid`,
              endpoint: `https://gate.example.invalid/?token=${FAKE}`,
            }),
          ],
        );
        // Core 0045's copy of that Gatekeeper's address (#620 review M2) — as a backfill on a database
        // that never ran this scrub would have left it without its own redaction — and a clean one.
        await client.query(
          `insert into objects (workspace_id, id, object_type, properties) values ($1, $2, 'Gatekeeper', $3::jsonb)`,
          [
            workspaceId,
            ids.cleanGatekeeper,
            JSON.stringify({
              transportKind: 'ssh',
              target: 'ssh://deploy@db-1.example.invalid',
              name: 'ssh://deploy@db-1.example.invalid',
              endpoint: 'https://gate-db-1.example.invalid',
            }),
          ],
        );
        for (const [id, name] of [
          [ids.systemA, `https://ops:${FAKE}@grafana.example.invalid`],
          [ids.systemB, `https://admin:${FAKE}@grafana.example.invalid`],
          [ids.systemHeld, `https://db-1.example.invalid/?token=${FAKE}`],
          [ids.systemClean, 'https://db-1.example.invalid/'],
        ] as const) {
          await client.query(
            `insert into objects (workspace_id, id, object_type, identity_key, properties)
             values ($1, $2, 'ConnectedSystem', $3::jsonb, $4::jsonb)`,
            [workspaceId, id, JSON.stringify({ name }), JSON.stringify({ target: name })],
          );
        }
        await client.query(
          `insert into workspace_self_connections
             (workspace_id, gatekeeper_object_id, connector, target, endpoint) values
             ($1, $2, 'http', $3, $4), ($1, $5, 'ssh', $6, $7)`,
          [
            workspaceId,
            ids.gatekeeper,
            `https://ops:${FAKE}@grafana.example.invalid/d?token=${FAKE}`,
            `https://gate.example.invalid/?token=${FAKE}`,
            ids.cleanGatekeeper,
            'ssh://deploy@db-1.example.invalid',
            'https://gate-db-1.example.invalid',
          ],
        );
        // Review of #549 (B2): what the graph store now scrubs, written raw before it did — a gate's
        // observed Object and an agent-asserted Fact between it and the Gatekeeper.
        await client.query(
          `insert into objects (workspace_id, id, object_type, properties) values ($1, $2, 'Container', $3::jsonb)`,
          [
            workspaceId,
            ids.observed,
            JSON.stringify({ image: 'app:1', env: { DB_PASSWORD: PLAIN, LOG_LEVEL: 'info' } }),
          ],
        );
        await client.query(
          `insert into links (workspace_id, id, link_type, source_object_id, target_object_id, properties,
                              epistemic_status, activity_id, asserted_by)
           values ($1, $2, 'runs_on', $3, $4, $5::jsonb, 'asserted', $6, $7)`,
          [
            workspaceId,
            ids.fact,
            ids.observed,
            ids.gatekeeper,
            JSON.stringify({ note: `login with token=${FAKE}`, since: '2026-10-01' }),
            ids.turn,
            ownerId,
          ],
        );
        for (const [gateId, definition] of [
          [
            ids.gateWithTarget,
            {
              transportKind: 'mcp',
              target: `https://ops:${FAKE}@mcp.example.invalid/mcp`,
              credentialMode: 'shared',
              manifestSource: null,
            },
          ],
          [
            ids.gateWithManifest,
            {
              transportKind: 'http',
              target: 'https://billing.example.invalid',
              credentialMode: 'shared',
              manifestSource: `https://billing.example.invalid/openapi.json?api_key=${FAKE}`,
            },
          ],
        ] as const) {
          await client.query(
            `insert into gate_instances
               (gate_id, connector, display_name, transport_kind, target, endpoint, health_endpoint,
                operations, status, health, hosted, definition, updated_at)
             values ($1, $2, $1, $2, $3, '', null, '[]'::jsonb, 'discovered', 'unknown', true, $4::jsonb, now())`,
            [gateId, definition.transportKind, definition.target, JSON.stringify(definition)],
          );
        }
        await client.query(
          `insert into audit_records (workspace_id, id, actor_principal_id, action, resource_type, resource_id, payload) values
             ($1, $2, $3, 'action_request.complete', 'action_request', $4, $5::jsonb),
             ($1, $6, $3, 'action_request.fail', 'action_request', $7, $8::jsonb),
             ($1, $9, $3, 'action_request.complete', 'action_request', $10, $11::jsonb)`,
          [
            workspaceId,
            ids.completeAudit,
            ownerId,
            randomUUID(),
            JSON.stringify({
              resultingStatus: 'executed',
              resultMetadata: { issued: { token: 'issued-plain-value' } },
            }),
            ids.failAudit,
            randomUUID(),
            JSON.stringify({
              resultingStatus: 'failed',
              reason: `mysql: PGPASSWORD=${FAKE} rejected`,
            }),
            ids.scrubbedAudit,
            randomUUID(),
            JSON.stringify({
              resultingStatus: 'executed',
              resultMetadata: { issued: { token: '[redacted]' } },
              resultRedaction: { redactedValues: 1, paths: ['issued.token'] },
            }),
          ],
        );
        await client.query(
          `insert into sources (workspace_id, id, kind, owner_principal_id, visibility)
           values ($1, $2, 'worker_run', $3, 'workspace')`,
          [workspaceId, ids.workerRunSource, ownerId],
        );
        for (const [name, content] of Object.entries(gateContents)) {
          const id = ids[name as keyof typeof gateContents];
          const activityId = randomUUID();
          await client.query(
            `insert into activities (workspace_id, id, kind, status, started_by)
             values ($1, $2, $3, 'completed', $4)`,
            [
              workspaceId,
              activityId,
              name === 'otherObservation' ? 'gatekeeper_observe' : 'worker_gate_call',
              ownerId,
            ],
          );
          await client.query(
            `insert into observations (workspace_id, id, source_id, activity_id, content)
             values ($1, $2, $3, $4, $5::jsonb)`,
            [workspaceId, id, ids.workerRunSource, activityId, JSON.stringify(content)],
          );
        }
      });
    });

    afterAll(async () => {
      // The platform catalog is shared by every test; the workspace rows are not.
      await admin((client) =>
        client.query('delete from gate_instances where gate_id = any($1::text[])', [
          [ids.gateWithTarget, ids.gateWithManifest],
        ]),
      );
      await pool.end();
    });

    it("reads the columns it compares from the catalog: a file's text and a worksheet's name among them (C-005 AT4c)", async () => {
      const compared = new Map(
        (await admin(comparedTables)).map((table) => [table.name, table.columns]),
      );
      expect(compared.get('attachment_segments')).toContain('text');
      expect(compared.get('attachment_units')).toEqual(['kind', 'name']);
      expect(compared.get('attachments')).toEqual(
        expect.arrayContaining(['filename', 'summary', 'error_reason']),
      );
    });

    it('a dry run reports the seeded rows and writes nothing', async () => {
      const before = await snapshot();
      const counted: { category: string; id: string }[] = [];
      const result = await scrubRawSecrets(pool, {
        confirm: false,
        batchSize: 3,
        onCounted: (category, row) => counted.push({ category, id: row.id }),
      });
      expect(result.executed).toBe(false);
      expect(result.auditRecordId).toBeNull();
      expect(await snapshot()).toEqual(before);
      for (const name of [
        'turnReports',
        'decisions',
        'toolCallRecords',
        'selfConnectionAddresses',
        'gatekeeperNames',
        'connectedSystems',
        'connectionActivities',
      ] as const) {
        expect(result.categories[name].affected).toBeGreaterThanOrEqual(1);
        expect(result.categories[name].examples).toEqual([]);
      }
      const listed = (name: keyof typeof result.categories) =>
        result.categories[name].examples.map((e) => e.id);
      // Examples are capped; a crowded test database may list others first.
      for (const [name, id] of [
        ['taskInputs', ids.task],
        ['connectionTargets', ids.connectionRequest],
        ['gatekeeperAddresses', ids.gatekeeper],
        ['gateInstanceAddresses', ids.gateWithTarget],
        ['gateInstanceAddresses', ids.gateWithManifest],
        ['factProperties', ids.fact],
        ['objectProperties', ids.observed],
        ['gateCallObservations', ids.gateCallRaw],
        ['gateCallObservations', ids.gateCallRawCut],
        // Legacy 168 review: a platform API key's shape is counted, never rewritten.
        ['turnReportKeyShapes', ids.turn],
        ['turnReportKeyShapes', ids.decisionsOnlyTurn],
        ['decisionKeyShapes', ids.agentDecision],
        ['toolCallRecordKeyShapes', ids.toolMessage],
        // Legacy 1239: a chat Turn's record and a WorkerRun's, this one by its run and place.
        ['toolCallRecordIdentities', ids.identityToolMessage],
        ...[1, 2, 3, 4, 5].map(
          (n) => ['toolCallRecordIdentities', `${ids.workerRun}/${n}`] as const,
        ),
        // Any audit row whose payload holds a value the value patterns hide.
        ['auditPayloads', ids.failAudit],
      ] as const) {
        expect(result.categories[name].affected).toBeGreaterThanOrEqual(1);
        if (result.categories[name].affected <= 20) expect(listed(name)).toContain(id);
        // onCounted is not capped: every seeded row is named, however crowded the database.
        expect(counted).toContainEqual({ category: name, id });
      }
      for (const name of [
        'taskInputs',
        'connectionTargets',
        'gatekeeperAddresses',
        'gateInstanceAddresses',
        'factProperties',
        'objectProperties',
        'auditResults',
        'auditPayloads',
        'gateCallObservations',
        'turnReportKeyShapes',
        'decisionKeyShapes',
        'toolCallRecordKeyShapes',
        'toolCallRecordIdentities',
        'connectedSystemDuplicates',
      ] as const) {
        expect(counted.filter((row) => row.category === name)).toHaveLength(
          result.categories[name].affected,
        );
      }
      expect(result.categories.auditResults.affected).toBeGreaterThanOrEqual(2);
      for (const id of [ids.toolMessage, ids.cleanToolMessage, `${ids.workerRun}/6`]) {
        expect(counted).not.toContainEqual({ category: 'toolCallRecordIdentities', id });
      }
      // No field-name rule over a whole payload: a plain value under `token` is `auditResults`'
      // (the result rule), and a value already masked is nobody's.
      for (const id of [ids.completeAudit, ids.scrubbedAudit]) {
        expect(counted).not.toContainEqual({ category: 'auditPayloads', id });
      }
      // Legacy 817: a row kept as the rule keeps it — marked, whole or cut — a clean one, and an
      // Observation of another Activity kind are not counted.
      for (const id of [
        ids.gateCallKept,
        ids.gateCallKeptCut,
        ids.gateCallClean,
        ids.otherObservation,
      ]) {
        expect(counted).not.toContainEqual({ category: 'gateCallObservations', id });
      }
      // Whether a cut name collides is known only once the ones before it are rewritten.
      for (const id of [ids.systemA, ids.systemB, ids.systemHeld]) {
        expect(counted).not.toContainEqual({ category: 'connectedSystemDuplicates', id });
      }
    }, 180_000);

    it('--yes rewrites the copies people read, counts the rest, and audits counts only', async () => {
      const before = await snapshot();
      const counted: { category: string; id: string }[] = [];
      const result = await scrubRawSecrets(pool, {
        confirm: true,
        batchSize: 3,
        onCounted: (category, row) => counted.push({ category, id: row.id }),
      });
      expect(result.executed).toBe(true);
      const after = await snapshot();

      expect(after.turn).toEqual({
        summary: `ran env: CAPABILITY_HANDLE=[redacted]; digest ${KEY_SHAPE}; --password \\"[redacted]\\"`,
        decisions: [
          'use PGPASSWORD=[redacted]',
          'keep the plain one',
          `pin ${KEY_SHAPE}`,
          'ran sh -c "export API_TOKEN=\\"[redacted]\\""',
          'posted payload={\\"password\\":\\"[redacted]\\"}',
          'logged "cmd": "export API_TOKEN=\\\\\\"[redacted]\\\\\\""',
          'read {"user":"bob","password": "[redacted]',
          'set TOKEN="[redacted]"[redacted] first',
        ],
        model: 'm',
      });
      expect(after.agentDecision).toBe(
        `rotate it, key ${KEY_SHAPE}; the old one was PGPASSWORD=[redacted] and before that --password \\"[redacted]\\"`,
      );
      // A person's Decision is not agent text: out of this scrub's scope.
      expect(after.approvalDecision).toBe(`approved; PGPASSWORD=${FAKE}`);
      expect(after.tool).toEqual({
        ...toolContent,
        result: {
          ...toolContent.result,
          text: `{\n  "user": "bob",\n  "password": "[redacted]",\n  "note": "token=[redacted]",\n  "cmd": "export API_TOKEN=\\"[redacted]\\" && run",\n  "x": "${KEY_SHAPE}"\n}`,
        },
        redactedValues: 4,
      });
      expect(after.cleanTool).toEqual(cleanToolContent);
      // The platform's copy loses what could carry a credential; the Gatekeeper keeps its own.
      expect(after.selfConnections).toEqual(
        [
          {
            gatekeeper_object_id: ids.gatekeeper,
            target: 'https://grafana.example.invalid/d',
            endpoint: 'https://gate.example.invalid/',
          },
          {
            gatekeeper_object_id: ids.cleanGatekeeper,
            target: 'ssh://deploy@db-1.example.invalid',
            endpoint: 'https://gate-db-1.example.invalid',
          },
        ].sort((a, b) => (a.gatekeeper_object_id < b.gatekeeper_object_id ? -1 : 1)),
      );

      // Legacy 375: a landing's copy of the target nothing calls is cut; a user name alone is no
      // credential, and the same metadata on another Activity kind is not this copy.
      expect(after.landings).toEqual(
        [
          {
            id: ids.landingActivity,
            metadata: { kind: 'http', target: 'https://grafana.example.invalid/d' },
          },
          {
            id: ids.cleanLandingActivity,
            metadata: { kind: 'ssh', target: 'ssh://deploy@db-1.example.invalid' },
          },
          { id: ids.otherActivity, metadata: landingMetadata },
        ].sort((a, b) => (a.id < b.id ? -1 : 1)),
      );

      // Legacy 384: a label nothing calls — the Gatekeeper's name and its systems' are cut. Of two
      // systems whose names differed only in a credential, the first in key order takes the cut
      // name; the other, and one whose cut name was already held, give their identity keys up.
      expect(after.gatekeeper).toMatchObject({ name: 'https://grafana.example.invalid/' });
      const grafana = 'https://grafana.example.invalid/';
      const db1 = 'https://db-1.example.invalid/';
      const [holder, duplicate] = [ids.systemA, ids.systemB].sort();
      expect(after.systems).toEqual(
        [
          { id: holder, identity_key: { name: grafana }, properties: { target: grafana } },
          {
            id: duplicate,
            identity_key: null,
            properties: { target: grafana, name: grafana, duplicateOf: holder },
          },
          {
            id: ids.systemHeld,
            identity_key: null,
            properties: { target: db1, name: db1, duplicateOf: ids.systemClean },
          },
          { id: ids.systemClean, identity_key: { name: db1 }, properties: { target: db1 } },
        ].sort((a, b) => ((a.id as string) < (b.id as string) ? -1 : 1)),
      );
      for (const id of [duplicate, ids.systemHeld]) {
        expect(counted).toContainEqual({ category: 'connectedSystemDuplicates', id });
      }
      expect(counted).not.toContainEqual({ category: 'connectedSystemDuplicates', id: holder });

      // Counted, never rewritten.
      expect(after.task).toEqual(taskInput);
      expect(after.target).toBe(`https://ops:${FAKE}@grafana.example.invalid`);
      expect(after.gatekeeper).toMatchObject({
        endpoint: `https://gate.example.invalid/?token=${FAKE}`,
      });
      expect(after.gates.map((row: { target: string }) => row.target)).toContain(
        `https://ops:${FAKE}@mcp.example.invalid/mcp`,
      );
      expect(JSON.stringify(after.gates)).toContain(`api_key=${FAKE}`);
      expect(JSON.stringify(after.audits)).toContain('issued-plain-value');
      expect(after.observed).toMatchObject({ env: { DB_PASSWORD: PLAIN } });
      expect(after.fact).toMatchObject({ note: `login with token=${FAKE}` });
      // Legacy 817: Observations are insert-only; every one is left as it was.
      expect(after.observations).toEqual(
        Object.entries(gateContents)
          .map(([name, content]) => ({ id: ids[name as keyof typeof gateContents], content }))
          .sort((a, b) => (a.id < b.id ? -1 : 1)),
      );
      for (const id of [ids.gateCallRaw, ids.gateCallRawCut]) {
        expect(counted).toContainEqual({ category: 'gateCallObservations', id });
      }
      // Legacy 168 review: the rewrite keeps a platform API key's shape (any 32 bytes in base64url:
      // a digest, a public key) and lists the row by id instead, for the keys still valid among
      // them to be found and rotated.
      expect(counted).toContainEqual({ category: 'turnReportKeyShapes', id: ids.turn });
      expect(counted).toContainEqual({
        category: 'turnReportKeyShapes',
        id: ids.decisionsOnlyTurn,
      });
      expect(after.decisionsOnlyTurn).toEqual(decisionsOnlyMetadata);
      expect(counted).toContainEqual({ category: 'decisionKeyShapes', id: ids.agentDecision });
      expect(counted).toContainEqual({ category: 'toolCallRecordKeyShapes', id: ids.toolMessage });
      expect(counted).not.toContainEqual({
        category: 'toolCallRecordKeyShapes',
        id: ids.cleanToolMessage,
      });
      // Legacy 1239: an id is what its record is kept by, so these are listed and left as they are.
      for (const id of [ids.identityToolMessage, `${ids.workerRun}/1`]) {
        expect(counted).toContainEqual({ category: 'toolCallRecordIdentities', id });
      }
      expect(after.identityTool).toEqual(before.identityTool);
      expect(after.workerTools).toEqual(before.workerTools);

      const audit = await admin(
        async (client) =>
          (
            await client.query<{
              action: string;
              actor_user_id: string | null;
              payload: Record<string, unknown>;
            }>('select action, actor_user_id, payload from audit_records where id = $1', [
              result.auditRecordId,
            ])
          ).rows[0],
      );
      expect(audit).toMatchObject({
        action: RAW_SECRET_SCRUB_AUDIT_ACTION,
        actor_user_id: null,
        payload: { channel: 'cli', attributedActor: false, completed: true },
      });
      for (const leak of [HANDLE, FAKE, PLAIN, KEY_SHAPE, 'issued-plain-value']) {
        expect(JSON.stringify(audit)).not.toContain(leak);
      }
    }, 180_000);

    it('a second run rewrites nothing it already rewrote', async () => {
      const before = await snapshot();
      const second = await scrubRawSecrets(pool, { confirm: true, batchSize: 50 });
      expect(await snapshot()).toEqual(before);
      expect(second.auditRecordId).not.toBeNull();
      // Legacy 787: a landing copy the first run cut (or that carried nothing) is not found again.
      // Test files run one at a time on a database (vitest.config.ts), and the first run cut every
      // workspace's copies, so none is left anywhere; a clean copy counted on every run would never
      // clear, and the snapshot above cannot see that (rewriting a value to itself changes nothing).
      expect(second.categories.connectionActivities).toMatchObject({ affected: 0, values: 0 });
      // A platform API key's shape is never rewritten, so its row is listed on every run.
      expect(second.categories.turnReports).toMatchObject({ affected: 0, values: 0 });
      expect(second.categories.turnReportKeyShapes.affected).toBeGreaterThanOrEqual(1);
    }, 180_000);
  },
);
