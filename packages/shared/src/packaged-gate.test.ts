import { readFileSync } from 'node:fs';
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
    ['gatekeeper-', 'format'],
    ['gatekeeper--ops', 'format'],
    ['gatekeeper-docker', 'taken'],
    ['docker', 'taken'],
    ['ragflow', 'taken'],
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
      expect(compose).toContain('GATE_ID: <gate-id>\n');
      expect(compose).not.toContain('docker');
    }
  });

  it('gives an ssh gate its command policy, a cli gate none', () => {
    expect(contentOf(ssh, 'compose')).toContain('GATE_SSH_POLICY_FILE: /data/config/policy.json');
    expect(contentOf(cli, 'compose')).not.toContain('GATE_SSH_');
  });

  it('builds nothing, changes no tracked file and mounts what it reads read-only', () => {
    for (const deployment of [ssh, cli]) {
      const compose = contentOf(deployment, 'compose');
      expect(compose).toContain('image: nexttime-ai-gate-host\n');
      expect(compose).not.toContain('build:');
      expect(compose).not.toContain('./deploy');
      expect(compose).toContain('config/gatekeepers/ops-host:/data/config:ro');
      expect(compose).toContain('secrets/ops-host:/data/secrets:ro');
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
