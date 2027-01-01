import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ChangeSegmentDetailWire,
  ChangeVerificationResultWire,
  PackInstallPreviewWire,
  PackInstallResultWire,
  PackWire,
  Role,
} from '@nexttime/shared';
import { CHANGE_VERIFICATION_COOLDOWN_SECONDS } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  type GateTarget,
  type GatekeeperClient,
  GatekeeperClientError,
} from '../../adapters/gatekeeper-client/index.js';
import { normalizeGateEndpoint, registerGatekeeper } from '../../governance/gatekeepers/index.js';
import { type ChangeSource, ChangeVerificationCooldownError } from '../change-plan/index.js';
import { type PackFixtureDirs, skillFile, writePackFixture } from '../packs/fixture.js';
import {
  latestPackVersion,
  loadPackRegistry,
  readPackRequirements,
  requirePack,
} from '../packs/index.js';
import { ForbiddenError } from './authorize.js';
import { sourceRequirementsChecker } from './change-verification.js';
import { dispatchCapability } from './dispatch.js';
import { setGatekeeperReadHandlerDeps } from './gatekeeper-read-handlers.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * application/gateway — change-verification.integration (S11 P1-E): where the systems a pack needs
 * stand in a workspace (`readPackRequirements`: connected / can_enable / needs_platform, read from
 * the gate catalog, with the gates and the offered instances behind each), how a verification run finds them
 * (`sourceRequirementsChecker`: the connected Gatekeepers' health through the gate's own health
 * endpoint, the path `get_gatekeeper` uses), and the capabilities around it: `list_packs` shows
 * each pack's requirements, `install_pack` verifies the segment it recorded right after the commit
 * as the person who installed (`trigger: system`), `verify_change_segment` is the owner's and is
 * refused within the cooldown.
 *
 * Gated on `DATABASE_URL`. Connector names are this file's own (the catalog is platform-wide).
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');
/** Platform-scope tables are written as the migrations' role (see operation-governance's test). */
const ADMIN_PLACEHOLDER = '00000000-0000-0000-0000-000000000000';

type Ws = { readonly workspaceId: string; readonly ownerId: string; readonly memberId: string };

function humanCaller(workspaceId: string, principalId: string, role: Role): ResolvedCaller {
  return {
    channel: 'human',
    principal: { workspaceId, id: principalId, kind: 'human', role, displayName: role },
    session: {
      workspaceId,
      id: randomUUID(),
      principalId,
      kind: 'web',
      onBehalfOf: principalId,
      status: 'active',
      createdAt: new Date(),
      expiresAt: null,
    },
  };
}

/** A health client answering by endpoint; anything else is unreachable. */
function fakeHealthClient(
  answers: ReadonlyMap<string, 'ok' | 'misconfigured' | 'unauthorized'>,
): GatekeeperClient {
  return {
    health: async (target: GateTarget) => {
      const answer = answers.get(target.endpoint);
      if (answer === 'ok') return { status: 'ok' };
      if (answer === 'misconfigured') {
        return { status: 'degraded', unusableOperations: ['host.uptime'] };
      }
      if (answer === 'unauthorized') {
        throw new GatekeeperClientError('no', { code: 'unauthorized', status: 401 });
      }
      throw new Error('connection refused');
    },
  } as unknown as GatekeeperClient;
}

describe.runIf(DATABASE_URL !== undefined)(
  'application/gateway — pack requirements and change verification (S11 P1-E, integration, real Postgres)',
  () => {
    let pool: Pool;
    let fixture: PackFixtureDirs | undefined;
    const suffix = randomUUID().slice(0, 8);
    const connector = (role: string) => `p1e-${role}-${suffix}`;

    async function newWorkspace(): Promise<Ws> {
      const workspaceId = randomUUID();
      const ownerId = randomUUID();
      const memberId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [
            workspaceId,
            'p1e-verification',
          ]);
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'human', 'owner', 'owner'), ($1, $3, 'human', 'member', 'member')`,
            [workspaceId, ownerId, memberId],
          );
        },
        { skipRoleSwitch: true },
      );
      return { workspaceId, ownerId, memberId };
    }

    const inWorkspace = <T>(ws: Ws, fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId: ws.workspaceId, principalId: ws.ownerId }, fn);

    const asAdmin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId: ADMIN_PLACEHOLDER, principalId: ADMIN_PLACEHOLDER }, fn, {
        skipRoleSwitch: true,
      });

    const addConnector = (name: string, mode: 'disabled' | 'self_serve' | 'platform_preset') =>
      asAdmin((client) =>
        client.query("insert into connectors (name, kind, mode) values ($1, 'http', $2)", [
          name,
          mode,
        ]),
      );

    const addInstance = (gateId: string, name: string, endpoint: string, status: string) =>
      asAdmin((client) =>
        client.query(
          `insert into gate_instances (gate_id, connector, display_name, transport_kind, endpoint, status)
           values ($1, $2, $1, 'http', $3, $4)`,
          [gateId, name, endpoint, status],
        ),
      );

    async function addGatekeeper(ws: Ws, endpoint: string): Promise<string> {
      return inWorkspace(ws, async (client) => {
        const activity = await client.query<{ id: string }>(
          `insert into activities (workspace_id, kind, status, started_by) values ($1, 'test.p1e', 'running', $2) returning id`,
          [ws.workspaceId, ws.ownerId],
        );
        const { gatekeeperId } = await registerGatekeeper(client, ws.workspaceId, {
          name: `gate-${randomUUID().slice(0, 8)}`,
          transportKind: 'http',
          target: 'system',
          endpoint,
          activityId: activity.rows[0]?.id ?? '',
          registeredBy: { id: ws.ownerId, kind: 'human' },
        });
        return gatekeeperId;
      });
    }

    /** A Gatekeeper the workspace enabled from a catalog instance in `status`. */
    async function linkCatalogGate(ws: Ws, name: string, status: string): Promise<string> {
      const endpoint = `https://${name}-${randomUUID().slice(0, 8)}.example.invalid`;
      const gateId = `${name}-${randomUUID().slice(0, 6)}`;
      await addInstance(gateId, name, endpoint, status);
      const gatekeeperId = await addGatekeeper(ws, endpoint);
      await asAdmin((client) =>
        client.query(
          `insert into workspace_gate_links (workspace_id, gate_id, gatekeeper_object_id, enabled_by)
           values ($1, $2, $3, $4)`,
          [ws.workspaceId, gateId, gatekeeperId, ws.ownerId],
        ),
      );
      return gatekeeperId;
    }

    /** A Gatekeeper the workspace connected itself on `name`, suspended by the platform or not. */
    async function connectSelf(
      ws: Ws,
      name: string,
      suspended = false,
    ): Promise<{ gatekeeperId: string; endpoint: string }> {
      const endpoint = `https://${name}-${randomUUID().slice(0, 8)}.example.invalid`;
      const gatekeeperId = await addGatekeeper(ws, endpoint);
      await withWorkspace(
        pool,
        { workspaceId: ws.workspaceId, principalId: ws.ownerId },
        (client) =>
          client.query(
            `insert into workspace_self_connections
               (workspace_id, gatekeeper_object_id, connector, target, endpoint, endpoint_key,
                connected_by, suspended_at, suspended_by_user_id)
             values ($1, $2, $3, 'system', $4, $5, $6,
                     case when $7 then now() end, case when $7 then gen_random_uuid() end)`,
            [
              ws.workspaceId,
              gatekeeperId,
              name,
              endpoint,
              normalizeGateEndpoint(endpoint),
              ws.ownerId,
              suspended,
            ],
          ),
        { skipRoleSwitch: true },
      );
      return { gatekeeperId, endpoint };
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
    });

    afterEach(async () => {
      setGatekeeperReadHandlerDeps({});
      Reflect.deleteProperty(process.env, 'EXTRA_PACKS_DIR');
      if (fixture) await rm(fixture.root, { recursive: true, force: true });
      fixture = undefined;
    });

    afterAll(async () => {
      await pool.end();
    });

    it('readPackRequirements: the first state that holds, per connector, in order', async () => {
      const ws = await newWorkspace();
      await addConnector(connector('linked'), 'platform_preset');
      await addConnector(connector('off'), 'platform_preset');
      await addConnector(connector('offered'), 'platform_preset');
      await addConnector(connector('open'), 'self_serve');
      await addConnector(connector('self'), 'self_serve');
      await addConnector(connector('cut'), 'self_serve');
      await addConnector(connector('closed'), 'disabled');
      // S11 P1-F: a packaged gate's connector — a preset of its name cannot add an instance to it.
      await asAdmin((client) =>
        client.query(
          "insert into connectors (name, kind, packaged, mode) values ($1, 'http', true, 'platform_preset')",
          [connector('boxed')],
        ),
      );

      const linked = await linkCatalogGate(ws, connector('linked'), 'enabled');
      // Linked, but the platform turned the instance off: not connected, nothing else offered.
      await linkCatalogGate(ws, connector('off'), 'disabled');
      await addInstance(
        `${connector('offered')}-a`,
        connector('offered'),
        'https://offered.example.invalid',
        'enabled',
      );
      const self = await connectSelf(ws, connector('self'));
      await connectSelf(ws, connector('cut'), true);

      const names = [
        'linked',
        'off',
        'offered',
        'open',
        'self',
        'cut',
        'closed',
        'missing',
        'boxed',
      ].map(connector);
      // S11 P1-F: the platform ships presets of these; only an unconnected, unoffered one whose
      // connector no packaged gate holds is one an administrator can connect from its preset.
      const presets = new Set(['linked', 'offered', 'missing', 'boxed'].map(connector));
      const statuses = await inWorkspace(ws, (client) =>
        readPackRequirements(client, ws.workspaceId, names, presets),
      );
      const gate = (id: string) => ({ id, name: expect.stringMatching(/^gate-/) });
      const none = { gatekeepers: [], offered: [], detached: [], platformPreset: false };
      // A self-serve connector the workspace has not connected (`open`) or whose connection the
      // platform suspended (`cut`) is not something a pack's owner could connect on their own: a
      // workspace connects the generic transports only (P1-E2 dropped `can_connect`).
      expect(statuses).toEqual([
        {
          connector: connector('linked'),
          state: 'connected',
          gatekeepers: [gate(linked)],
          offered: [],
          detached: [],
          platformPreset: false,
        },
        { connector: connector('off'), state: 'needs_platform', ...none },
        {
          connector: connector('offered'),
          state: 'can_enable',
          gatekeepers: [],
          offered: [
            { gateId: `${connector('offered')}-a`, displayName: `${connector('offered')}-a` },
          ],
          detached: [],
          platformPreset: false,
        },
        { connector: connector('open'), state: 'needs_platform', ...none },
        {
          connector: connector('self'),
          state: 'connected',
          gatekeepers: [gate(self.gatekeeperId)],
          offered: [],
          detached: [],
          platformPreset: false,
        },
        { connector: connector('cut'), state: 'needs_platform', ...none },
        { connector: connector('closed'), state: 'needs_platform', ...none },
        {
          connector: connector('missing'),
          state: 'needs_platform',
          ...none,
          platformPreset: true,
        },
        { connector: connector('boxed'), state: 'needs_platform', ...none },
      ]);
      // Another workspace has not linked the enabled instance: the platform offers it.
      const other = await newWorkspace();
      expect(
        (
          await inWorkspace(other, (client) =>
            readPackRequirements(client, other.workspaceId, [connector('linked')]),
          )
        )[0]?.state,
      ).toBe('can_enable');
    });

    it('sourceRequirementsChecker: probes each connected Gatekeeper through its health endpoint', async () => {
      const ws = await newWorkspace();
      await addConnector(connector('probed'), 'self_serve');
      await addConnector(connector('absent'), 'self_serve');
      const up = await connectSelf(ws, connector('probed'));
      const locked = await connectSelf(ws, connector('probed'));
      const down = await connectSelf(ws, connector('probed'));
      setGatekeeperReadHandlerDeps({
        gatekeeperClient: fakeHealthClient(
          new Map([
            [up.endpoint, 'ok'],
            [locked.endpoint, 'unauthorized'],
          ]),
        ),
      });
      fixture = await writePackFixture({
        'needs-pack': [
          {
            requires: [connector('probed'), connector('absent')],
            skills: [skillFile('fix-it', 'Fix the thing.', '# Fix it')],
          },
        ],
      });
      const version = latestPackVersion(requirePack(await loadPackRegistry(fixture), 'needs-pack'));
      const source: ChangeSource = {
        kind: 'pack',
        name: 'needs-pack',
        version: '1',
        digest: version.digest,
      };

      // What to probe is read in a transaction; the gates are probed after it, on no connection
      // (legacy 1074, site 2).
      const read = () =>
        inWorkspace(ws, (client) =>
          sourceRequirementsChecker(client, ws.workspaceId, fixture)(source, []),
        );
      const prepared = await read();
      const found = await prepared.ask();
      expect(found.sourceFound).toBe(true);
      expect(found.requirements).toHaveLength(2);
      expect(found.requirements[0]).toMatchObject({
        connector: connector('probed'),
        state: 'connected',
      });
      const health = new Map(found.requirements[0]?.gates.map((gate) => [gate.id, gate.health]));
      expect(health).toEqual(
        new Map([
          [up.gatekeeperId, 'ok'],
          [locked.gatekeeperId, 'unauthorized'],
          [down.gatekeeperId, 'unreachable'],
        ]),
      );
      expect(found.requirements[1]).toEqual({
        connector: connector('absent'),
        state: 'needs_platform',
        gates: [],
      });
      // S11 P1-F: a version that builds on no pack has no dependencies to check.
      expect(found.dependencies).toEqual([]);

      // What it probes is the same read again, and moves when a gate is added to a system.
      expect((await read()).basis).toBe(prepared.basis);
      await connectSelf(ws, connector('probed'));
      expect((await read()).basis).not.toBe(prepared.basis);

      // Another digest for the same name and version is not a version this deployment has.
      const unknown = await inWorkspace(ws, (client) =>
        sourceRequirementsChecker(
          client,
          ws.workspaceId,
          fixture,
        )(
          {
            ...source,
            digest: `sha256:${'0'.repeat(64)}`,
          },
          [],
        ),
      );
      expect(await unknown.ask()).toEqual({
        sourceFound: false,
        requirements: [],
        dependencies: [],
      });
    });

    it('sourceRequirementsChecker, admin proposal (legacy 630): the gates what the segment wrote runs through, by system, each probed; a gate the platform cut off is not', async () => {
      const ws = await newWorkspace();
      await addConnector(connector('ap-runs'), 'self_serve');
      await addConnector(connector('ap-cut'), 'self_serve');
      await addConnector(connector('ap-catalog'), 'platform_preset');
      await addConnector(connector('ap-unused'), 'self_serve');
      const up = await connectSelf(ws, connector('ap-runs'));
      const down = await connectSelf(ws, connector('ap-runs'));
      const partial = await connectSelf(ws, connector('ap-runs'));
      const suspended = await connectSelf(ws, connector('ap-cut'), true);
      const alsoCut = await connectSelf(ws, connector('ap-cut'));
      const disabled = await linkCatalogGate(ws, connector('ap-catalog'), 'disabled');
      // A gate of the workspace no item runs through is not looked at.
      const untouched = await connectSelf(ws, connector('ap-unused'));
      setGatekeeperReadHandlerDeps({
        gatekeeperClient: fakeHealthClient(
          new Map([
            [up.endpoint, 'ok'],
            [partial.endpoint, 'misconfigured'],
            [alsoCut.endpoint, 'ok'],
            [untouched.endpoint, 'ok'],
          ]),
        ),
      });
      const source: ChangeSource = {
        kind: 'admin_proposal',
        name: 'aa5-ops',
        version: randomUUID(),
        digest: `sha256:${'1'.repeat(64)}`,
      };
      const gone = randomUUID();
      const check = async (gates: readonly { id: string; name: string }[]) =>
        (
          await inWorkspace(ws, (client) =>
            sourceRequirementsChecker(client, ws.workspaceId)(source, gates),
          )
        ).ask();

      // Nothing it wrote runs through a gate (Skills only, a Worker with none): nothing to probe.
      expect(await check([])).toEqual({ sourceFound: true, requirements: [], dependencies: [] });

      const found = await check([
        { id: up.gatekeeperId, name: 'up' },
        { id: down.gatekeeperId, name: 'down' },
        { id: partial.gatekeeperId, name: 'partial' },
        { id: suspended.gatekeeperId, name: 'suspended' },
        { id: alsoCut.gatekeeperId, name: 'also-cut' },
        { id: disabled, name: 'disabled' },
        { id: gone, name: 'gone-gate' },
      ]);
      expect(found.sourceFound).toBe(true);
      expect(found.dependencies).toEqual([]);
      const bySystem = new Map(
        found.requirements.map((requirement) => [requirement.connector, requirement]),
      );
      expect([...bySystem.keys()].sort()).toEqual(
        [connector('ap-catalog'), connector('ap-cut'), connector('ap-runs'), 'gone-gate'].sort(),
      );
      // Both listed gates of a system are probed, the one down included.
      expect(bySystem.get(connector('ap-runs'))?.state).toBe('connected');
      expect(
        new Map(bySystem.get(connector('ap-runs'))?.gates.map((gate) => [gate.id, gate.health])),
      ).toEqual(
        new Map([
          [up.gatekeeperId, 'ok'],
          [down.gatekeeperId, 'unreachable'],
          // Legacy 1185: it refuses some of its own Operations. Recorded as not confirmed, in a
          // value the previous release can read back.
          [partial.gatekeeperId, 'unreachable'],
        ]),
      );
      // A suspended connection makes its system the platform's to bring back; the other listed gate
      // of it is still probed and shown.
      expect(bySystem.get(connector('ap-cut'))).toMatchObject({
        state: 'needs_platform',
        gates: [{ id: alsoCut.gatekeeperId, health: 'ok' }],
      });
      expect(bySystem.get(connector('ap-catalog'))).toEqual({
        connector: connector('ap-catalog'),
        state: 'needs_platform',
        gates: [],
      });
      // A gate that is no longer there goes by the name the segment recorded.
      expect(bySystem.get('gone-gate')).toEqual({
        connector: 'gone-gate',
        state: 'needs_platform',
        gates: [],
      });
    });

    it('install_pack verifies what it installed as the installer (trigger system); verify_change_segment is the owner’s, with a cooldown', async () => {
      const ws = await newWorkspace();
      const owner = humanCaller(ws.workspaceId, ws.ownerId, 'owner');
      const member = humanCaller(ws.workspaceId, ws.memberId, 'member');
      const call = <T>(caller: ResolvedCaller, name: string, params: unknown) =>
        dispatchCapability({ pool }, caller, name, params) as Promise<T>;

      const listed = (await call<{ items: PackWire[] }>(member, 'list_packs', {})).items.find(
        (pack) => pack.name === 'ops-base',
      );
      expect(listed?.requirements).toHaveLength(1);
      expect(listed?.requirements[0]?.connector).toBe('docker');
      // The catalog is platform-wide and other tests may add docker to it: never connected here.
      expect(listed?.requirements[0]?.state).not.toBe('connected');
      expect(listed?.versions.map((v) => [v.version, v.requiredConnectors])).toEqual([
        [1, []],
        [2, ['docker']],
        [3, ['docker']],
        [4, ['docker']],
      ]);

      const preview = await call<PackInstallPreviewWire>(owner, 'preview_pack_install', {
        name: 'ops-base',
      });
      expect(preview.pack.requirements).toEqual(listed?.requirements);
      const installed = await call<PackInstallResultWire>(owner, 'install_pack', {
        name: 'ops-base',
        version: preview.targetVersion,
        reviewedDigest: preview.digest,
        confirmedOrdinals: preview.items
          .filter((item) => item.classification === 'authority_widening')
          .map((item) => item.ordinal),
      });
      expect(installed.pack).toMatchObject({ status: 'up_to_date', installedVersion: 4 });
      expect(installed.verification).toMatchObject({
        trigger: 'system',
        verifiedBy: { id: ws.ownerId, kind: 'human' },
        passed: false,
        sourceFound: true,
        items: [
          { ordinal: 1, kind: 'skill_version', state: 'in_effect' },
          { ordinal: 2, kind: 'worker_definition_version', state: 'in_effect' },
        ],
        requirements: [{ connector: 'docker', met: false, gates: [] }],
      });
      const segmentId = installed.segmentId;
      if (!segmentId) throw new Error('install recorded no segment');
      const audits = await inWorkspace(ws, async (client) => {
        const result = await client.query<{ actor: string; trigger: string }>(
          `select actor_principal_id as actor, payload ->> 'trigger' as trigger from audit_records
            where workspace_id = $1 and action = 'change_segment.verify' and resource_id = $2`,
          [ws.workspaceId, segmentId],
        );
        return result.rows;
      });
      expect(audits).toEqual([{ actor: ws.ownerId, trigger: 'system' }]);

      const detail = await call<ChangeSegmentDetailWire>(member, 'get_change_segment', {
        segmentId,
      });
      expect(detail.segment.status).toBe('verification_failed');
      expect(detail.verification).toEqual(installed.verification);

      await expect(call(member, 'verify_change_segment', { segmentId })).rejects.toBeInstanceOf(
        ForbiddenError,
      );
      const cooldown = await call<ChangeVerificationResultWire>(owner, 'verify_change_segment', {
        segmentId,
      }).catch((err: unknown) => err);
      expect(cooldown).toBeInstanceOf(ChangeVerificationCooldownError);
    });

    it('legacy 1074 (site 2): install_pack and verify_change_segment probe the gates with no segment row locked', async () => {
      const ws = await newWorkspace();
      const owner = humanCaller(ws.workspaceId, ws.ownerId, 'owner');
      const call = <T>(name: string, params: unknown) =>
        dispatchCapability({ pool }, owner, name, params) as Promise<T>;
      await addConnector(connector('site2'), 'self_serve');
      const gate = await connectSelf(ws, connector('site2'));

      /** Whether every segment of the workspace is free, asked from another connection. */
      const segmentsFree = () =>
        inWorkspace(ws, async (client) => {
          const all = await client.query('select id from change_segments where workspace_id = $1', [
            ws.workspaceId,
          ]);
          const free = await client.query(
            'select id from change_segments where workspace_id = $1 for update skip locked',
            [ws.workspaceId],
          );
          return all.rowCount !== 0 && free.rowCount === all.rowCount;
        });
      const free: boolean[] = [];
      /** Moves the gate to another address while it is being probed, once (review #501 on #1766). */
      let moveWhileProbed = false;
      setGatekeeperReadHandlerDeps({
        gatekeeperClient: {
          health: async (target: GateTarget) => {
            free.push(await segmentsFree());
            if (moveWhileProbed) {
              moveWhileProbed = false;
              await withWorkspace(
                pool,
                { workspaceId: ws.workspaceId, principalId: ws.ownerId },
                (client) =>
                  client.query(
                    `update objects
                        set properties = jsonb_set(properties, '{endpoint}', to_jsonb($3::text))
                      where workspace_id = $1 and id = $2`,
                    [ws.workspaceId, gate.gatekeeperId, `https://moved-${suffix}.example.invalid`],
                  ),
                { skipRoleSwitch: true },
              );
            }
            if (target.endpoint === gate.endpoint) return { status: 'ok' };
            throw new Error('connection refused');
          },
        } as unknown as GatekeeperClient,
      });
      const pack = `p1074-${suffix}`;
      fixture = await writePackFixture(
        {
          [pack]: [
            {
              requires: [connector('site2')],
              skills: [skillFile('fix-it-1074', 'Fix the thing.', '# Fix it')],
            },
          ],
        },
        { extra: true },
      );
      process.env.EXTRA_PACKS_DIR = fixture.packsDir;

      const preview = await call<PackInstallPreviewWire>('preview_pack_install', { name: pack });
      const installed = await call<PackInstallResultWire>('install_pack', {
        name: pack,
        version: preview.targetVersion,
        reviewedDigest: preview.digest,
        confirmedOrdinals: preview.items
          .filter((item) => item.classification === 'authority_widening')
          .map((item) => item.ordinal),
      });
      expect(installed.verification).toMatchObject({
        trigger: 'system',
        passed: true,
        requirements: [
          {
            connector: connector('site2'),
            met: true,
            gates: [{ id: gate.gatekeeperId, health: 'ok' }],
          },
        ],
      });
      expect(free).toEqual([true]);
      const segmentId = installed.segmentId;
      if (!segmentId) throw new Error('install recorded no segment');

      // Past the cooldown, the owner verifies it again.
      await withWorkspace(
        pool,
        { workspaceId: ws.workspaceId, principalId: ws.ownerId },
        async (client) => {
          await client.query('set local session_replication_role = replica');
          await client.query(
            `update change_segments set verified_at = verified_at - make_interval(secs => $3)
              where workspace_id = $1 and id = $2`,
            [ws.workspaceId, segmentId, CHANGE_VERIFICATION_COOLDOWN_SECONDS + 1],
          );
        },
        { skipRoleSwitch: true },
      );
      const again = await call<ChangeVerificationResultWire>('verify_change_segment', {
        segmentId,
      });
      expect(again.segment.status).toBe('verified');
      expect(again.verification).toMatchObject({ trigger: 'manual', passed: true });
      expect(free).toEqual([true, true]);

      // The gate moves while it is probed: that answer (the old address's, ok) is not written; the
      // run probes the new address and records what it answered.
      await withWorkspace(
        pool,
        { workspaceId: ws.workspaceId, principalId: ws.ownerId },
        async (client) => {
          await client.query('set local session_replication_role = replica');
          await client.query(
            `update change_segments set verified_at = verified_at - make_interval(secs => $3)
              where workspace_id = $1 and id = $2`,
            [ws.workspaceId, segmentId, CHANGE_VERIFICATION_COOLDOWN_SECONDS + 1],
          );
        },
        { skipRoleSwitch: true },
      );
      moveWhileProbed = true;
      const moved = await call<ChangeVerificationResultWire>('verify_change_segment', {
        segmentId,
      });
      expect(free).toEqual([true, true, true, true]);
      expect(moved.verification).toMatchObject({
        trigger: 'manual',
        passed: false,
        requirements: [{ connector: connector('site2'), met: false }],
      });
      expect(moved.verification.requirements[0]?.gates[0]?.health).not.toBe('ok');
    });
  },
);
