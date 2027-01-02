import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type ChangeScopeReader,
  ChangeScopeUnavailableError,
  GatekeeperBase,
  InMemoryIdempotencyStore,
  createGatekeeperServer,
  operationDefinitionDigest,
} from '@nexttime/gatekeeper-base';
import {
  type GateChangeRefusalRule,
  type Operation,
  gateChangeRefusalRuleOf,
} from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { createChangeScope } from './change-scope.js';
import { createHostView } from './host-view.js';
import {
  type FakeContainerSeed,
  createFakeDockerClient,
} from './test-support/fake-docker-client.js';
import { OPEN_SCOPES } from './test-support/open-scopes.js';
import { createDockerTransport } from './transport.js';

/**
 * Legacy 1153: the Operations that change something act only on the compose projects a platform
 * administrator allowed, and never on the platform's own. Exercised through `GatekeeperBase` — the
 * entry points the server calls — over a fake Docker client that records every restart, start and
 * stop, so "refused" always also means "nothing was sent".
 */

const MANIFEST = JSON.parse(
  readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'manifest.json'),
    'utf8',
  ),
) as Operation[];

const PLATFORM = 'nexttime-ai';
const GATE_HOSTNAME = '9a9a9a9a9a9a';
const inProject = (project: string) => ({ 'com.docker.compose.project': project });

const GATE: FakeContainerSeed = {
  id: `${GATE_HOSTNAME}${'0'.repeat(52)}`,
  name: 'nexttime-ai-gatekeeper-docker-1',
  image: 'gatekeeper-docker',
  labels: inProject(PLATFORM),
};
const POSTGRES: FakeContainerSeed = {
  id: 'b1b1b1b1b1b1',
  name: 'nexttime-ai-postgres-1',
  image: 'postgres',
  labels: inProject(PLATFORM),
};
const APP: FakeContainerSeed = {
  id: 'c1c1c1c1c1c1',
  name: 'app-web-1',
  image: 'app',
  labels: inProject('app'),
};
const APP_STOPPED: FakeContainerSeed = {
  id: 'c2c2c2c2c2c2',
  name: 'app-worker-1',
  image: 'app',
  running: false,
  labels: inProject('app'),
};
const OTHER: FakeContainerSeed = {
  id: 'd1d1d1d1d1d1',
  name: 'media-1',
  image: 'media',
  labels: inProject('media'),
};
const LOOSE: FakeContainerSeed = { id: 'e1e1e1e1e1e1', name: 'scratch', image: 'busybox' };
const HOST = [GATE, POSTGRES, APP, APP_STOPPED, OTHER, LOOSE];

function buildGate(
  options: {
    readonly allowed?: readonly string[] | null;
    readonly readAllowed?: ChangeScopeReader;
    readonly seeds?: readonly FakeContainerSeed[];
    readonly ownContainerId?: string;
  } = {},
) {
  const client = createFakeDockerClient(options.seeds ?? HOST);
  const scope = createChangeScope({
    host: createHostView({ client, ownContainerId: options.ownContainerId ?? GATE_HOSTNAME }),
    readAllowed: options.readAllowed ?? (async () => options.allowed ?? null),
  });
  const gate = new GatekeeperBase({
    manifest: MANIFEST,
    transport: createDockerTransport(client, { ...OPEN_SCOPES, change: scope }),
    credentialResolver: { resolve: async () => ({}) },
    idempotencyStore: new InMemoryIdempotencyStore(),
  });
  return { gate, client, scope };
}

/** Every change Operation aimed at one container's project, as the caller would name it. */
function changesTo(target: FakeContainerSeed): ReadonlyArray<[string, Record<string, unknown>]> {
  const project = target.labels?.['com.docker.compose.project'];
  return [
    ['container.restart', { id: target.name }],
    ...(project === undefined
      ? []
      : ([
          ['compose.up', { project }],
          ['compose.down', { project }],
        ] as Array<[string, Record<string, unknown>]>)),
  ];
}

/** Both the preview and the apply of `operation` are refused under `rule` with `why`, and Docker was
 *  told to change nothing. */
async function expectRefused(
  built: ReturnType<typeof buildGate>,
  operation: string,
  params: Record<string, unknown>,
  rule: GateChangeRefusalRule,
  why: RegExp,
): Promise<void> {
  const refused = { name: 'OperationRefusedError', message: expect.stringMatching(why) };
  const preview = await built.gate.simulate(operation, params).catch((err: unknown) => err);
  expect(preview).toMatchObject(refused);
  expect(gateChangeRefusalRuleOf((preview as Error).message)).toBe(rule);
  await expect(
    built.gate.apply(operation, params, `req-${operation}-${JSON.stringify(params)}`),
  ).rejects.toMatchObject(refused);
  expect(built.client.restartCalls).toEqual([]);
  expect(built.client.startCalls).toEqual([]);
  expect(built.client.stopCalls).toEqual([]);
}

describe('docker gate change scope (legacy 1153)', () => {
  it('changes a project on the list: restart, up and down, preview and apply', async () => {
    const { gate, client } = buildGate({ allowed: ['app'] });
    await expect(gate.simulate('container.restart', { id: APP.name })).resolves.toMatchObject({
      description: expect.stringContaining('restart container "app-web-1"'),
    });
    await gate.apply('container.restart', { id: APP.name }, 'req-restart');
    await gate.simulate('compose.up', { project: 'app' });
    await gate.apply('compose.up', { project: 'app' }, 'req-up');
    await gate.simulate('compose.down', { project: 'app' });
    await gate.apply('compose.down', { project: 'app' }, 'req-down');
    expect(client.restartCalls).toEqual([{ id: APP.id, timeoutSeconds: 10 }]);
    expect(client.startCalls).toEqual([APP_STOPPED.id]);
    expect(client.stopCalls).toEqual([APP.id, APP_STOPPED.id]);
  });

  it('refuses a project that is not on the list, naming it and the list', async () => {
    const built = buildGate({ allowed: ['app', 'blog'] });
    for (const [operation, params] of changesTo(OTHER)) {
      await expectRefused(
        built,
        operation,
        params,
        'not_listed',
        /"media".* is not among the compose projects .*\(allowed: app, blog\); nothing was changed$/,
      );
    }
  });

  it('a listed name allows that project alone: not a longer one, not another case', async () => {
    const near = ['app2', 'app-staging', 'App'].map((project, i) => ({
      id: `a${i}a${i}a${i}a${i}a${i}a${i}`,
      name: `near-${i}`,
      image: 'x',
      labels: inProject(project),
    }));
    const built = buildGate({ allowed: ['app'], seeds: [...HOST, ...near] });
    for (const target of near) {
      for (const [operation, params] of changesTo(target)) {
        await expectRefused(built, operation, params, 'not_listed', /\(allowed: app\)/);
      }
    }
  });

  it('refuses every form of naming a container by the project it is really in', async () => {
    const built = buildGate({ allowed: ['app'] });
    for (const id of [OTHER.id, OTHER.id.slice(0, 3), OTHER.name]) {
      await expectRefused(built, 'container.restart', { id }, 'not_listed', /container "media-1"/);
    }
  });

  it("refuses the platform's own project even when the list names it", async () => {
    const built = buildGate({ allowed: [PLATFORM, 'app'] });
    for (const [operation, params] of changesTo(POSTGRES)) {
      await expectRefused(
        built,
        operation,
        params,
        'platform_project',
        /is part of the platform itself, which this gate never changes/,
      );
    }
  });

  it('refuses a container that belongs to no compose project', async () => {
    await expectRefused(
      buildGate({ allowed: ['app'] }),
      'container.restart',
      { id: LOOSE.name },
      'no_project',
      /container "scratch" belongs to no compose project/,
    );
  });

  it('refuses every change while no list is set, saying who sets it', async () => {
    const built = buildGate({ allowed: null });
    for (const [operation, params] of changesTo(APP)) {
      await expectRefused(
        built,
        operation,
        params,
        'list_unset',
        /no platform administrator has set yet .*cannot change .*"app"/,
      );
    }
  });

  it('refuses every change under an empty list', async () => {
    const built = buildGate({ allowed: [] });
    for (const [operation, params] of changesTo(APP)) {
      await expectRefused(built, operation, params, 'not_listed', /\(allowed: none\)/);
    }
  });

  it('refuses every change when the list cannot be read, with the reason', async () => {
    const built = buildGate({
      readAllowed: async () => {
        throw new ChangeScopeUnavailableError('the platform could not be reached');
      },
    });
    for (const [operation, params] of changesTo(APP)) {
      await expectRefused(
        built,
        operation,
        params,
        'list_unavailable',
        /could not be read: the platform could not be reached/,
      );
    }
  });

  it('asks for the list on every change: a name taken off it is refused at the next call', async () => {
    let allowed: readonly string[] = ['app'];
    const { gate, client } = buildGate({ readAllowed: async () => allowed });
    await gate.apply('container.restart', { id: APP.id }, 'req-1');
    allowed = [];
    await expect(gate.apply('container.restart', { id: APP.id }, 'req-2')).rejects.toMatchObject({
      name: 'OperationRefusedError',
    });
    expect(client.restartCalls).toHaveLength(1);
  });

  it('a refused apply frees its key: the same request runs once the project is allowed', async () => {
    let allowed: readonly string[] | null = null;
    const { gate, client } = buildGate({ readAllowed: async () => allowed });
    await expect(gate.apply('container.restart', { id: APP.id }, 'req-1')).rejects.toMatchObject({
      name: 'OperationRefusedError',
    });
    allowed = ['app'];
    await gate.apply('container.restart', { id: APP.id }, 'req-1');
    expect(client.restartCalls).toHaveLength(1);
  });

  it('refuses every change when the gate cannot find its own container', async () => {
    const built = buildGate({ allowed: ['app'], ownContainerId: '777777777777' });
    for (const [operation, params] of changesTo(APP)) {
      await expectRefused(
        built,
        operation,
        params,
        'platform_unknown',
        /cannot tell which compose project/,
      );
    }
  });

  it('does not take a container that only carries its host name for its own', async () => {
    // Docker resolves names too: a container called like this gate's host name is another one, and
    // believing it would leave the platform's real project unprotected.
    const impostor: FakeContainerSeed = {
      id: 'f7f7f7f7f7f7',
      name: '777777777777',
      image: 'x',
      labels: inProject('media'),
    };
    await expectRefused(
      buildGate({
        allowed: [PLATFORM, 'app'],
        seeds: [...HOST, impostor],
        ownContainerId: '777777777777',
      }),
      'container.restart',
      { id: POSTGRES.name },
      'platform_unknown',
      /cannot tell which compose project/,
    );
  });

  it('refuses every change when its own container is in no compose project', async () => {
    await expectRefused(
      buildGate({ allowed: ['app'], seeds: [{ ...GATE, labels: {} }, POSTGRES, APP] }),
      'container.restart',
      { id: APP.id },
      'platform_unknown',
      /cannot tell which compose project/,
    );
  });

  it('reading stays open: list, inspect, logs and compose.ls ask for no list', async () => {
    const { gate } = buildGate({
      readAllowed: async () => {
        throw new Error('a read must not ask');
      },
    });
    await gate.observe('containers.list', { all: true });
    await gate.observe('compose.ls', {});
    await gate.observe('container.inspect', { id: POSTGRES.name });
    await gate.observe('container.logs_tail', { id: POSTGRES.name });
    await gate.simulate('container.inspect', { id: POSTGRES.name });
  });

  it('over the wire a refusal is 403 operation_refused and carries the reason', async () => {
    const { gate } = buildGate({ allowed: ['app'] });
    const token = 'legacy-1153-test-token-'.padEnd(40, 'x');
    const app = createGatekeeperServer({ gate, token });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/gate/apply',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          operation: 'container.restart',
          params: { id: POSTGRES.name },
          actionRequestId: 'req-1',
          operationDigest: operationDefinitionDigest(
            MANIFEST.find((op) => op.name === 'container.restart'),
          ),
        },
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({
        ok: false,
        error: {
          code: 'operation_refused',
          message: expect.stringMatching(
            /^change_scope_platform_project: docker gate: .* is part of the platform itself/,
          ),
        },
      });
    } finally {
      await app.close();
    }
  });
});

describe('docker gate: what a heartbeat reports of the change scope (legacy 1153)', () => {
  it("the platform's own project, and the others on the host, sorted and once each", async () => {
    const { scope } = buildGate();
    await expect(scope.announced()).resolves.toEqual({
      kind: 'compose_project',
      platform: PLATFORM,
      available: ['app', 'media'],
    });
  });

  it('leaves out a label value a list could not hold', async () => {
    const odd: FakeContainerSeed = {
      id: 'f1f1f1f1f1f1',
      name: 'odd',
      image: 'x',
      labels: inProject('has space'),
    };
    const { scope } = buildGate({ seeds: [...HOST, odd] });
    expect((await scope.announced()).available).toEqual(['app', 'media']);
  });

  it('keeps the last answer while Docker fails, and says nothing it does not know before the first', async () => {
    const { client, scope } = buildGate();
    const list = client.listContainers.bind(client);
    client.listContainers = async () => {
      throw new Error('daemon down');
    };
    const unknown = { kind: 'compose_project', platform: null, available: [] };
    await expect(scope.announced()).resolves.toEqual(unknown);
    client.listContainers = list;
    const known = await scope.announced();
    expect(known.available).toEqual(['app', 'media']);
    client.listContainers = async () => {
      throw new Error('daemon down');
    };
    await expect(scope.announced()).resolves.toEqual(known);
  });

  it('does not wait for a Docker daemon that hangs', async () => {
    const client = createFakeDockerClient(HOST);
    client.listContainers = () => new Promise(() => undefined);
    const scope = createChangeScope({
      host: createHostView({ client, ownContainerId: GATE_HOSTNAME, scanTimeoutMs: 20 }),
      readAllowed: async () => null,
    });
    await expect(scope.announced()).resolves.toMatchObject({ available: [] });
  });
});
