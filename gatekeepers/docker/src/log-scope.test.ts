import { readFileSync } from 'node:fs';
import {
  GatekeeperBase,
  InMemoryIdempotencyStore,
  type LogScopeReader,
  LogScopeUnavailableError,
} from '@nexttime/gatekeeper-base';
import {
  GATE_LOG_SCOPE_LIMIT,
  GateAnnouncedLogScopeSchema,
  type GateLogRefusalRule,
  type Operation,
  gateLogRefusalRuleOf,
} from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { createChangeScope } from './change-scope.js';
import { createHostView } from './host-view.js';
import { createLogScope } from './log-scope.js';
import {
  type FakeContainerSeed,
  createFakeDockerClient,
} from './test-support/fake-docker-client.js';
import { createDockerTransport } from './transport.js';

/**
 * Legacy 1164: a platform service's log is read only while a platform administrator has named that
 * service (I-DG6), and the two lists do not touch (I-DG8). Exercised through `GatekeeperBase` over
 * a fake Docker client that records every log it is asked for, so "refused" always also means "the
 * log was never fetched".
 */

const MANIFEST = JSON.parse(
  readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'),
) as Operation[];

const PLATFORM = 'nexttime-ai';
const GATE_HOSTNAME = '9a9a9a9a9a9a';
const of = (project: string, service?: string, oneoff?: string) => ({
  'com.docker.compose.project': project,
  ...(service === undefined ? {} : { 'com.docker.compose.service': service }),
  ...(oneoff === undefined ? {} : { 'com.docker.compose.oneoff': oneoff }),
});
const seed = (
  id: string,
  name: string,
  labels: Readonly<Record<string, string>> = {},
): FakeContainerSeed => ({ id: id.repeat(12 / id.length), name, image: 'x', labels });

const GATE = {
  ...seed('9a', 'nexttime-ai-gatekeeper-docker-1', of(PLATFORM, 'gatekeeper-docker', 'False')),
  id: `${GATE_HOSTNAME}${'0'.repeat(52)}`,
};
const KERNEL = seed('b1', 'nexttime-ai-kernel-1', of(PLATFORM, 'kernel', 'False'));
const KERNEL_ONEOFF = seed('b2', 'nexttime-ai-kernel-run-1f2e', of(PLATFORM, 'kernel', 'True'));
const POSTGRES = seed('b3', 'nexttime-ai-postgres-1', of(PLATFORM, 'postgres', 'False'));
const UNLABELLED = seed('b4', 'nexttime-ai-odd', of(PLATFORM));
const AGENT = seed('b5', 'nexttime-entry-alice', { 'nexttime.role': 'entry' });
const APP = seed('c1', 'app-web-1', of('app', 'web', 'False'));
/** Another project's service under a name the platform has too. */
const APP_KERNEL = seed('c2', 'app-kernel-1', of('app', 'kernel', 'False'));
const LOOSE = seed('e1', 'scratch');
const HOST = [GATE, KERNEL, KERNEL_ONEOFF, POSTGRES, UNLABELLED, AGENT, APP, APP_KERNEL, LOOSE];

const mustNotAsk = async (): Promise<never> => {
  throw new Error('this list must not be asked for');
};

function buildGate(
  options: {
    readonly named?: readonly string[] | null;
    readonly readNamed?: LogScopeReader;
    readonly readChangeable?: LogScopeReader;
    readonly ownContainerId?: string;
  } = {},
) {
  const client = createFakeDockerClient(HOST);
  const host = createHostView({ client, ownContainerId: options.ownContainerId ?? GATE_HOSTNAME });
  const log = createLogScope({
    host,
    readAllowed: options.readNamed ?? (async () => options.named ?? null),
  });
  const change = createChangeScope({ host, readAllowed: options.readChangeable ?? mustNotAsk });
  const gate = new GatekeeperBase({
    manifest: MANIFEST,
    transport: createDockerTransport(client, { change, log }),
    credentialResolver: { resolve: async () => ({}) },
    idempotencyStore: new InMemoryIdempotencyStore(),
  });
  return { gate, client, log, change };
}

/** Reading `target`'s log and asking what that would do are both refused under `rule` with `why`,
 *  and Docker was never asked for a log. */
async function expectRefused(
  built: ReturnType<typeof buildGate>,
  target: FakeContainerSeed,
  rule: GateLogRefusalRule,
  why: RegExp,
): Promise<void> {
  for (const asked of [
    built.gate.observe('container.logs_tail', { id: target.name }),
    built.gate.simulate('container.logs_tail', { id: target.name }),
  ]) {
    const refused = await asked.then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(refused).toMatchObject({
      name: 'OperationRefusedError',
      message: expect.stringMatching(why),
    });
    expect(gateLogRefusalRuleOf((refused as Error).message)).toBe(rule);
  }
  expect(built.client.logsTailCalls).toEqual([]);
}

async function expectRead(
  built: ReturnType<typeof buildGate>,
  target: FakeContainerSeed,
): Promise<void> {
  const before = built.client.logsTailCalls.length;
  await expect(
    built.gate.observe('container.logs_tail', { id: target.name }),
  ).resolves.toMatchObject({
    data: { id: target.name, text: expect.stringContaining(`fake logs for ${target.name}`) },
  });
  await built.gate.simulate('container.logs_tail', { id: target.name });
  expect(built.client.logsTailCalls.slice(before)).toEqual([target.id]);
}

describe('docker gate log scope (legacy 1164)', () => {
  it('reads a platform service that is named, and refuses one that is not, naming both', async () => {
    const built = buildGate({ named: ['kernel', 'caddy'] });
    await expectRefused(
      built,
      POSTGRES,
      'not_listed',
      /is the platform's own service "postgres", .*\(named: kernel, caddy\); a platform administrator names .*; no log was read$/,
    );
    await expectRead(built, KERNEL);
  });

  it('a name on the list is that service alone: not a longer one, not another case', async () => {
    for (const name of ['kern', 'kernel2', 'Kernel', 'nexttime-ai-kernel-1']) {
      await expectRefused(buildGate({ named: [name] }), KERNEL, 'not_listed', /"kernel"/);
    }
  });

  it('refuses every form of naming a container by the service it really is', async () => {
    const { gate, client } = buildGate({ named: ['kernel'] });
    for (const id of [POSTGRES.id, POSTGRES.id.slice(0, 4), POSTGRES.name]) {
      await expect(gate.observe('container.logs_tail', { id })).rejects.toThrow(
        /^log_scope_not_listed: .*"nexttime-ai-postgres-1"/,
      );
    }
    expect(client.logsTailCalls).toEqual([]);
  });

  it('refuses while no list is set, saying who names the services, and under an empty list', async () => {
    await expectRefused(
      buildGate({ named: null }),
      KERNEL,
      'list_unset',
      /no service has been named yet; a platform administrator names .* in the platform console/,
    );
    await expectRefused(buildGate({ named: [] }), KERNEL, 'not_listed', /\(named: none\)/);
  });

  it('refuses when the list cannot be read, with the reason', async () => {
    const readNamed = async () => {
      throw new LogScopeUnavailableError('the platform could not be reached');
    };
    await expectRefused(
      buildGate({ readNamed }),
      KERNEL,
      'list_unavailable',
      /could not be read: the platform could not be reached/,
    );
  });

  it('no list names a container without a service label, or a one-off one', async () => {
    const built = buildGate({ named: ['kernel', 'postgres'] });
    await expectRefused(built, UNLABELLED, 'not_listed', /none of its standing services/);
    await expectRefused(built, KERNEL_ONEOFF, 'not_listed', /none of its standing services/);
  });

  it('asks for the list on every read: a name taken off it is refused at the next call', async () => {
    let named: readonly string[] = ['kernel'];
    const { gate, client } = buildGate({ readNamed: async () => named });
    await gate.observe('container.logs_tail', { id: KERNEL.name });
    named = [];
    await expect(gate.observe('container.logs_tail', { id: KERNEL.name })).rejects.toMatchObject({
      name: 'OperationRefusedError',
    });
    expect(client.logsTailCalls).toHaveLength(1);
  });

  it('does not ask for the list outside the platform’s project, whatever the service is called', async () => {
    for (const target of [APP, APP_KERNEL, LOOSE]) {
      await expectRead(buildGate({ readNamed: mustNotAsk }), target);
    }
  });

  it('reads no log at all when the gate cannot tell which project is the platform’s', async () => {
    for (const target of [KERNEL, APP, LOOSE]) {
      await expectRefused(
        buildGate({ named: ['kernel', 'web'], ownContainerId: '777777777777' }),
        target,
        'platform_unknown',
        /cannot tell which compose project/,
      );
    }
  });

  it('an agent container is refused as before, without asking for the list', async () => {
    const { gate, client } = buildGate({ readNamed: mustNotAsk });
    await expect(gate.observe('container.logs_tail', { id: AGENT.name })).rejects.toThrow(
      /is a platform agent container/,
    );
    expect(client.logsTailCalls).toEqual([]);
  });

  it('holds only the log: the lists and a container’s details stay readable', async () => {
    const { gate } = buildGate({ readNamed: mustNotAsk });
    await expect(gate.observe('containers.list', {})).resolves.toMatchObject({
      data: expect.arrayContaining([expect.objectContaining({ name: POSTGRES.name })]),
    });
    await gate.observe('compose.ls', {});
    await gate.observe('container.inspect', { id: POSTGRES.name });
    await gate.simulate('container.inspect', { id: POSTGRES.name });
  });

  it('the two lists do not touch: a named service is no more changeable, a changeable project no more readable', async () => {
    const named = buildGate({ named: ['kernel'], readChangeable: async () => [PLATFORM, 'app'] });
    await expect(named.gate.simulate('container.restart', { id: KERNEL.name })).rejects.toThrow(
      /^change_scope_platform_project: /,
    );
    await expectRefused(
      buildGate({ named: null, readChangeable: async () => [PLATFORM] }),
      KERNEL,
      'list_unset',
      /no service has been named yet/,
    );
    const asksOnlyItsOwn = buildGate({
      readNamed: mustNotAsk,
      readChangeable: async () => ['app'],
    });
    await asksOnlyItsOwn.gate.apply('container.restart', { id: APP.name }, 'req-1');
    expect(asksOnlyItsOwn.client.restartCalls).toHaveLength(1);
  });
});

describe('docker gate: what a heartbeat reports of the log scope (legacy 1164)', () => {
  it('the platform’s standing services, sorted and once each, and no other project’s', async () => {
    const { log } = buildGate();
    await expect(log.announced()).resolves.toEqual({
      kind: 'compose_service',
      available: ['gatekeeper-docker', 'kernel', 'postgres'],
    });
    const oneoffOnly = createHostView({
      client: createFakeDockerClient([GATE, KERNEL_ONEOFF]),
      ownContainerId: GATE_HOSTNAME,
    });
    expect((await oneoffOnly.scan()).services).toEqual(['gatekeeper-docker']);
  });

  it('leaves out a name a list could not hold: one odd name must not have the heartbeat refused', async () => {
    const host = createHostView({
      client: createFakeDockerClient([GATE, seed('f1', 'odd', of(PLATFORM, 'has space'))]),
      ownContainerId: GATE_HOSTNAME,
    });
    expect((await host.scan()).services).toEqual(['gatekeeper-docker']);
  });

  it('reports no more names than a list can hold: one too many must not have it refused either', async () => {
    const services = Array.from({ length: GATE_LOG_SCOPE_LIMIT }, (_, n) =>
      seed(n.toString(16).padStart(12, '0'), `many-${n}`, of(PLATFORM, `many-${n}`, 'False')),
    );
    const host = createHostView({
      client: createFakeDockerClient([GATE, ...services]),
      ownContainerId: GATE_HOSTNAME,
    });
    const announced = await createLogScope({ host, readAllowed: mustNotAsk }).announced();
    expect(announced?.available).toHaveLength(GATE_LOG_SCOPE_LIMIT);
    expect(GateAnnouncedLogScopeSchema.safeParse(announced).success).toBe(true);
  });

  it('says so when it cannot tell the platform’s project, rather than that it has no services', async () => {
    const { log } = buildGate({ ownContainerId: '777777777777' });
    await expect(log.announced()).resolves.toEqual({ kind: 'compose_service', available: null });
  });

  it('one heartbeat lists the containers once for both scopes, and the next lists them again', async () => {
    const { client, log, change } = buildGate();
    const list = client.listContainers.bind(client);
    let listed = 0;
    client.listContainers = (options) => {
      listed += 1;
      return list(options);
    };
    await Promise.all([change.announced(), log.announced()]);
    expect(listed).toBe(1);
    await Promise.all([change.announced(), log.announced()]);
    expect(listed).toBe(2);
  });
});
