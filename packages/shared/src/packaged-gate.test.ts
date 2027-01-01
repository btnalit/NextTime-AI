import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_GATE_SERVICES,
  OperationSchema,
  packagedGateDeployment,
  packagedGateIdProblem,
} from './index.js';

const COMPOSE = readFileSync(new URL('../../../docker-compose.yml', import.meta.url), 'utf8');

describe('packagedGateIdProblem (legacy 1185)', () => {
  it.each(['gatekeeper-ops-host', 'ops-host', 'gatekeeper-ssh-1', '7200-core'])(
    'takes %s',
    (gateId) => {
      expect(packagedGateIdProblem(gateId)).toBeUndefined();
    },
  );

  it.each([
    ['', 'format'],
    ['g', 'format'],
    ['Ops', 'format'],
    ['gatekeeper--ops', 'format'],
    ['gatekeeper-docker', 'taken'],
    ['docker', 'taken'],
    ['ragflow', 'taken'],
    ['gatekeeper-', 'generic'],
    ['gatekeeper-ssh', 'generic'],
    ['cli', 'generic'],
  ])('refuses %j as %s', (gateId, problem) => {
    expect(packagedGateIdProblem(gateId)).toBe(problem);
  });

  it('knows every gate service docker-compose.yml defines: an override naming one rewrites it', () => {
    const defined = [...COMPOSE.matchAll(/^ {2}(gatekeeper-[a-z0-9-]+):$/gm)].map((m) => m[1]);
    expect([...BUILT_IN_GATE_SERVICES].sort()).toEqual(defined.sort());
  });
});

describe('packagedGateDeployment (legacy 1185)', () => {
  const ssh = packagedGateDeployment({ kind: 'ssh', gateId: 'gatekeeper-ops-host' });
  const cli = packagedGateDeployment({ kind: 'cli', gateId: 'gatekeeper-ops-host' });
  const contentOf = (deployment: typeof ssh, id: string) =>
    deployment.files.find((file) => file.id === id)?.content ?? '';

  it('names everything after the gate id', () => {
    expect(ssh.system).toBe('ops-host');
    expect(ssh.service).toBe('gatekeeper-ops-host');
    expect(ssh.files.map((file) => file.path)).toEqual([
      '<NEXTTIME_DATA>/config/gatekeepers/ops-host/manifest.json',
      '<NEXTTIME_DATA>/config/gatekeepers/ops-host/policy.json',
      '<NEXTTIME_DATA>/config/docker-compose.override.yml',
    ]);
    expect(cli.files.map((file) => file.id)).toEqual(['manifest', 'compose']);
  });

  it('leaves placeholders for an id that cannot name a new gate', () => {
    for (const gateId of ['', 'gatekeeper-docker', 'gatekeeper-ssh']) {
      const compose = contentOf(packagedGateDeployment({ kind: 'ssh', gateId }), 'compose');
      expect(compose).toContain('  gatekeeper-<system>:\n');
      expect(compose).toContain('GATE_ID: "<gate-id>"\n');
      expect(compose).not.toContain('docker');
    }
  });

  it('gives an ssh gate its command policy, a cli gate none', () => {
    expect(contentOf(ssh, 'compose')).toContain('GATE_SSH_POLICY_FILE: /data/config/policy.json');
    expect(contentOf(cli, 'compose')).not.toContain('GATE_SSH_');
  });

  it("pins the target's host key: only the one in known_hosts, never one learnt on contact", () => {
    const compose = contentOf(ssh, 'compose');
    expect(compose).toContain('GATE_SSH_STRICT_HOST_KEY_CHECKING: "yes"\n');
    expect(compose).toContain('GATE_SSH_KNOWN_HOSTS_FILE: /data/secrets/known_hosts\n');
  });

  it('run again, keeps the key and the host key a person has compared', () => {
    const root = mkdtempSync(join(tmpdir(), 'packaged-gate-'));
    writeFileSync(join(root, '.env'), `NEXTTIME_DATA=${root}/data\n`);
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ssh-keyscan'), '#!/bin/sh\ncat "$SCAN"\n', { mode: 0o755 });
    writeFileSync(join(bin, 'chown'), '#!/bin/sh\n', { mode: 0o755 });
    // Making a key writes one that is new each time; `-lf` reads and writes nothing.
    writeFileSync(
      join(bin, 'ssh-keygen'),
      '#!/bin/sh\n[ "$1" = -lf ] && exit\nfor f; do :; done\necho "key $$" >"$f"\necho "pub $$" >"$f.pub"\n',
      { mode: 0o755 },
    );
    const prepare = (scan: string) => {
      writeFileSync(join(root, 'scan'), scan);
      return execFileSync('sh', ['-c', `${ssh.prepare}\n:`], {
        cwd: root,
        env: { PATH: `${bin}:${process.env.PATH}`, SCAN: join(root, 'scan') },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    };
    const secrets = join(root, 'data/secrets/gatekeepers/ops-host');
    const read = (name: string) => readFileSync(join(secrets, name), 'utf8');

    // The target does not answer yet: said, and read again on the next run.
    expect(prepare('')).toContain('no host key from');
    expect(prepare('# host:22 SSH-2.0-OpenSSH_10.0\n')).toContain('no host key from');
    const key = read('id_ed25519');
    // Another host key, then no answer at all: the one that was compared stays.
    for (const scan of ['host ssh-ed25519 first\n', 'host ssh-ed25519 second\n', '']) {
      expect(prepare(scan)).not.toContain('no host key');
      expect(read('known_hosts')).toBe('host ssh-ed25519 first\n');
      expect(read('id_ed25519')).toBe(key);
    }

    expect(statSync(secrets).mode & 0o777).toBe(0o750);
    expect(statSync(join(secrets, 'id_ed25519')).mode & 0o777).toBe(0o640);
  });

  it('builds nothing, changes no tracked file and mounts what it reads read-only', () => {
    for (const deployment of [ssh, cli]) {
      const compose = contentOf(deployment, 'compose');
      expect(compose).toContain('image: nexttime-ai-gate-host\n');
      expect(compose).not.toContain('build:');
      expect(compose).not.toContain('./deploy');
      expect(compose).toContain('config/gatekeepers/ops-host:/data/config:ro');
      expect(compose).toContain('/secrets/gatekeepers/ops-host:/data/secrets:ro');
      expect(deployment.start).toContain('up -d --no-build --force-recreate gatekeeper-ops-host');
    }
  });

  it('hardens the service as docker-compose.yml hardens gate-host', () => {
    const block = COMPOSE.slice(COMPOSE.indexOf('\n  gate-host:\n'));
    for (const line of ['read_only: true', 'cap_drop: [ALL]', 'no-new-privileges:true']) {
      expect(block).toContain(line);
      expect(contentOf(ssh, 'compose')).toContain(line);
    }
  });

  it('keeps a name YAML would read as a number, a date or nothing', () => {
    for (const system of ['0123', '1e3', '2026-12-26', 'null']) {
      const compose = contentOf(
        packagedGateDeployment({ kind: 'ssh', gateId: `gatekeeper-${system}` }),
        'compose',
      );
      expect(compose).toContain(`      GATE_ID: "gatekeeper-${system}"\n`);
      expect(compose).toContain(`      GATE_CONNECTOR: "${system}"\n`);
    }
  });

  it('gives a gate no directory of secrets the platform keeps itself, whatever its name', () => {
    const own = [...COMPOSE.matchAll(/\}\/secrets\/([a-z0-9-]+):\//g)].map((m) => m[1] ?? '');
    expect(own.sort()).toEqual(['gatekeeper-ragflow', 'llm-provider-keys', 'setup']);
    for (const system of own) {
      const deployment = packagedGateDeployment({ kind: 'ssh', gateId: `gatekeeper-${system}` });
      expect(deployment.system).toBe(system);
      for (const text of [deployment.prepare, contentOf(deployment, 'compose')]) {
        expect(text).toContain(`/secrets/gatekeepers/${system}`);
        expect(text).not.toContain(`/secrets/${system}`);
      }
    }
  });

  it('mounts the announce credential, never the root one (R-03)', () => {
    expect(contentOf(ssh, 'compose')).toContain(
      '- { source: internal_gate_to_kernel, target: internal_token }',
    );
  });

  it('starts from one read-only Operation the platform accepts', () => {
    for (const deployment of [ssh, cli]) {
      const operations = JSON.parse(contentOf(deployment, 'manifest')) as unknown[];
      expect(operations).toHaveLength(1);
      expect(OperationSchema.parse(operations[0]).mode).toBe('observe');
    }
  });
});
