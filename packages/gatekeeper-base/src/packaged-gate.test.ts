import { OperationSchema, packagedGateDeployment } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { loadSshPolicyTable } from './index.js';
import { assertClassificationAllowed, classifyCommand } from './kinds/ssh.js';

/** Legacy 1185: the files the console's 「接入一个系统」 launcher gives for an ssh gate make a gate
 *  that reads — the manifest's read is one the command policy lets through. */
describe('the packaged ssh gate the console describes', () => {
  const { files } = packagedGateDeployment({ kind: 'ssh', gateId: 'gatekeeper-ops-host' });
  const contentOf = (id: string) => files.find((file) => file.id === id)?.content ?? '';

  it('runs every Operation of its sample manifest under its sample policy', async () => {
    const policy = await loadSshPolicyTable(contentOf('policy'));
    const operations = OperationSchema.array().parse(JSON.parse(contentOf('manifest')));
    expect(operations.length).toBeGreaterThan(0);
    for (const operation of operations) {
      const command = operation.binding.kind === 'ssh' ? operation.binding.command_template : '';
      const classification = classifyCommand(command ?? '', policy);
      expect(() => assertClassificationAllowed(operation, classification)).not.toThrow();
      expect(() =>
        assertClassificationAllowed(operation, classifyCommand(command ?? '', [])),
      ).toThrow(/unclassified/);
    }
  });

  it('lets nothing else through its sample policy', async () => {
    const policy = await loadSshPolicyTable(contentOf('policy'));
    for (const command of [
      'reboot',
      'uptime -p',
      'uptime; reboot',
      'reboot #uptime',
      'rm -rf /srv/uptime',
    ]) {
      expect(classifyCommand(command, policy)).toMatchObject({
        mode: 'execute',
        unclassified: true,
      });
    }
  });
});
