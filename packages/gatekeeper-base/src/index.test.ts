import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { InMemoryIdempotencyStore } from './idempotency-store.js';
import {
  GatekeeperBase,
  VERSION,
  createGatekeeperServer,
  loadSshPolicyTable,
  parseGateCredentialMode,
  parseSshPort,
  startGatekeeperServer,
} from './index.js';
import type { Transport } from './kinds/index.js';

describe('@nexttime/gatekeeper-base', () => {
  it('exposes a semantic version', () => {
    expect(VERSION).toBe('0.1.0');
  });

  it('exports GatekeeperBase and createGatekeeperServer end-to-end for a trivial gate', async () => {
    const fakeTransport: Transport = {
      kind: 'http',
      async invoke() {
        return { data: { ok: true } };
      },
    };
    const gate = new GatekeeperBase({
      manifest: [
        {
          name: 'ping',
          binding: { kind: 'http', method: 'GET', path: '/ping' },
          params_schema: {},
          mode: 'observe',
          blast_radius: 'low',
          reversibility: false,
          auto_approvable: true,
          await_decision: false,
          reads: [],
          writes: [],
        },
      ],
      transport: fakeTransport,
      credentialResolver: { resolve: async () => ({}) },
      idempotencyStore: new InMemoryIdempotencyStore(),
    });

    const app = createGatekeeperServer({ gate, token: 'test-token-0123456789abcdef0123456789' });
    const response = await app.inject({
      method: 'GET',
      url: '/gate/describe_operations',
      headers: { authorization: 'Bearer test-token-0123456789abcdef0123456789' },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.ok).toBe(true);
    expect(body.result.operations).toHaveLength(1);
    await app.close();
  });
});

describe('parseGateCredentialMode (legacy 764)', () => {
  it('is shared when unset or empty', () => {
    expect(parseGateCredentialMode(undefined)).toBe('shared');
    expect(parseGateCredentialMode('')).toBe('shared');
  });

  it("takes either of the platform's credential modes", () => {
    expect(parseGateCredentialMode('shared')).toBe('shared');
    expect(parseGateCredentialMode('connected_account')).toBe('connected_account');
  });

  it('throws for any other value instead of silently running as a shared gate', () => {
    for (const raw of ['connected-account', 'Shared', 'per_principal', ' shared']) {
      expect(() => parseGateCredentialMode(raw)).toThrow(
        /GATE_CREDENTIAL_MODE must be shared \| connected_account/,
      );
    }
  });

  it('keeps a gate with an unknown mode from starting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-credential-mode-'));
    try {
      const tokenFile = join(dir, 'gate_token');
      writeFileSync(tokenFile, 'test-token-0123456789abcdef0123456789');
      const started = startGatekeeperServer({
        GATE_KERNEL_TOKEN_FILE: tokenFile,
        GATE_DATA_DIR: dir,
        GATE_TRANSPORT_KIND: 'cli',
        GATE_CREDENTIAL_MODE: 'connected-account',
        GATE_PORT: '0',
        GATE_BIND_ADDR: '127.0.0.1',
      });
      // Closed if it came up after all, so a failing run does not leave a listener behind.
      started.then((server) => server.close()).catch(() => undefined);
      await expect(started).rejects.toThrow(/GATE_CREDENTIAL_MODE must be/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('parseSshPort (review lane 5, P3 batch)', () => {
  it('returns undefined when unset or empty', () => {
    expect(parseSshPort(undefined)).toBeUndefined();
    expect(parseSshPort('')).toBeUndefined();
  });

  it('parses a valid port', () => {
    expect(parseSshPort('22')).toBe(22);
    expect(parseSshPort('65535')).toBe(65535);
  });

  it('throws for a non-numeric value instead of silently producing NaN', () => {
    expect(() => parseSshPort('not-a-port')).toThrow(/GATE_SSH_PORT/);
  });

  it('throws for an out-of-range or non-integer value', () => {
    expect(() => parseSshPort('0')).toThrow(/GATE_SSH_PORT/);
    expect(() => parseSshPort('70000')).toThrow(/GATE_SSH_PORT/);
    expect(() => parseSshPort('22.5')).toThrow(/GATE_SSH_PORT/);
  });
});

describe('loadSshPolicyTable (review lane 5, P3 batch)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-ssh-policy-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('returns [] when unset', async () => {
    expect(await loadSshPolicyTable(undefined)).toEqual([]);
  });

  it('parses inline JSON when the value starts with "[" (backward compat, e.g. accept-s2-ssh-gate)', async () => {
    expect(await loadSshPolicyTable('[]')).toEqual([]);
    const rule = [{ pattern: '^show', mode: 'observe', blastRadius: 'low', autoApprovable: true }];
    expect(await loadSshPolicyTable(JSON.stringify(rule))).toEqual(rule);
  });

  it('reads the policy table from a file path when the value is not inline JSON', async () => {
    const file = join(dir, 'policy.json');
    const rule = [{ pattern: '^show', mode: 'observe', blastRadius: 'low', autoApprovable: true }];
    writeFileSync(file, JSON.stringify(rule));
    expect(await loadSshPolicyTable(file)).toEqual(rule);
  });

  it('refuses a rule it could not hold a command to, naming the rule (legacy 1185)', async () => {
    const rule = { pattern: '^show', mode: 'observe', blastRadius: 'low', autoApprovable: true };
    const load = (...rules: unknown[]) => loadSshPolicyTable(JSON.stringify(rules));
    await expect(load(rule, { ...rule, blastRadius: 'hihg' })).rejects.toThrow(
      /GATE_SSH_POLICY_FILE: rule 2 blastRadius/,
    );
    await expect(load({ ...rule, mode: 'read' })).rejects.toThrow(/rule 1 mode/);
    await expect(load({ ...rule, pattern: '(' })).rejects.toThrow(/rule 1 pattern: not a valid/);
    await expect(load({ ...rule, pattern: '' })).rejects.toThrow(/rule 1 pattern/);
    // The rule's number and field, never what the file holds.
    const refusal = await load({ pattern: '(s3cret', mode: 's3cret', blastRadius: 's3cret' }).catch(
      (err: unknown) => String(err),
    );
    expect(refusal).toMatch(/rule 1 pattern.*rule 1 mode.*rule 1 blastRadius/);
    expect(refusal).not.toContain('s3cret');
    await expect(load({ ...rule, blast_radius: 'low', blastRadius: undefined })).rejects.toThrow(
      /rule 1 blastRadius/,
    );
    const file = join(dir, 'object.json');
    writeFileSync(file, JSON.stringify({ rules: [rule] }));
    await expect(loadSshPolicyTable(file)).rejects.toThrow(/the table/);
  });

  it('takes a rule that ran before: a note of the operator’s own, no autoApprovable', async () => {
    const rule = { pattern: '^show', mode: 'observe', blastRadius: 'low' };
    expect(await loadSshPolicyTable(JSON.stringify([{ ...rule, comment: 'reads' }]))).toEqual([
      { ...rule, autoApprovable: false },
    ]);
  });

  it('says which variable is wrong when the text is not JSON or the file cannot be read, never what it holds', async () => {
    const file = join(dir, 'not-json.json');
    writeFileSync(file, 's3cret');
    const refusal = (raw: string) => loadSshPolicyTable(raw).catch((err: unknown) => String(err));
    expect(await refusal(file)).toBe('Error: GATE_SSH_POLICY_FILE: not valid JSON');
    expect(await refusal('[s3cret')).toBe('Error: GATE_SSH_POLICY_FILE: not valid JSON');
    expect(await refusal(join(dir, 'absent.json'))).toBe(
      'Error: GATE_SSH_POLICY_FILE: the file could not be read (ENOENT)',
    );
  });
});
