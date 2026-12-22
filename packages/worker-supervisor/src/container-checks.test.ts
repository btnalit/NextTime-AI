import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONTAINER_CHECK_LINES, containerChecks } from './container-checks.js';

const repo = join(import.meta.dirname, '../../..');

describe('containerChecks (legacy 1163)', () => {
  it('returns the failed checks among the container’s other output, each once', () => {
    const output = [
      'nexttime-selfcheck check=models_json result=ok',
      'nexttime-selfcheck check=egress_via_proxy result=warn reason=proxied_request_failed',
      'nexttime-selfcheck check=pi_resource_discovery result=off system_prompt=platform skills=1',
      '{"type":"message_update","text":"the conversation"}',
      'nexttime-runtime check=model_address result=fail reason=unverifiable',
      'nexttime-runtime check=model_address result=fail reason=unverifiable',
      '',
    ].join('\n');
    expect(containerChecks(output)).toEqual([
      'nexttime-selfcheck check=egress_via_proxy result=warn reason=proxied_request_failed',
      'nexttime-runtime check=model_address result=fail reason=unverifiable',
    ]);
  });

  it('leaves out the variable names behind vars=', () => {
    expect(
      containerChecks(
        [
          'nexttime-selfcheck check=api_key_env result=fail vars=ACME_API_KEY',
          'nexttime-selfcheck check=handle_env result=fail reason=token_shaped_value vars=ACME',
        ].join('\n'),
      ),
    ).toEqual([
      'nexttime-selfcheck check=api_key_env result=fail',
      'nexttime-selfcheck check=handle_env result=fail reason=token_shaped_value',
    ]);
  });

  // The agent's shell can write to the container's output, so a line may look like a check and
  // carry anything.
  it('never returns text of the container’s own, whichever part of a check line carries it', () => {
    const lines = [
      'nexttime-runtime check=SYNTHETIC result=fail reason=unverifiable',
      'nexttime-runtime check=model_address result=fail reason=SYNTHETIC',
      'nexttime-runtime check=model_address result=fail reason=unverifiableSYNTHETIC',
      'nexttime-runtime check=model_address result=fail reason=unverifiable SYNTHETIC',
      'nexttime-runtime check=model_address result=fail SYNTHETIC',
      'nexttime-runtime check=model_address result=SYNTHETIC',
      'nexttime-selfcheck check=api_key_env result=fail vars=SYNTHETIC',
      'nexttime-SYNTHETIC check=model_address result=fail reason=unverifiable',
      'SYNTHETIC nexttime-runtime check=model_address result=fail reason=unverifiable',
      '{"text":"nexttime-runtime check=model_address result=fail reason=SYNTHETIC"}',
    ];
    const allowed = new Set([
      ...CONTAINER_CHECK_LINES,
      'nexttime-runtime check=unrecognized result=fail',
    ]);
    for (const line of lines) {
      for (const check of containerChecks(line)) {
        expect(allowed, line).toContain(check);
      }
    }
    expect(containerChecks(lines.join('\n')).join('\n')).not.toContain('SYNTHETIC');
  });

  it('reads a check only where a line begins with it, not where the conversation quotes one', () => {
    const line = 'nexttime-runtime check=model_address result=fail reason=unverifiable';
    expect(containerChecks(`{"text":"${line}"}\nit printed ${line}`)).toEqual([]);
  });
});

describe('CONTAINER_CHECK_LINES', () => {
  it('is what entrypoint.sh prints when a check fails or warns', () => {
    const script = readFileSync(join(repo, 'deploy/worker-runtime/entrypoint.sh'), 'utf8');
    const printed = [
      ...script.matchAll(
        /echo "(nexttime-selfcheck check=\S+ result=(?:fail|warn)(?: reason=[^\s"]+)?)/g,
      ),
    ].flatMap(([, line = '']) =>
      line.includes('${denied_route}')
        ? ['direct', 'proxied'].map((route) => line.replace(/\$\{denied_route\}/, route))
        : [line],
    );
    expect(printed.length).toBeGreaterThan(0);
    expect(printed.join('\n')).not.toContain('$');
    expect([...new Set(printed)].sort()).toEqual(
      CONTAINER_CHECK_LINES.filter((line) => line.startsWith('nexttime-selfcheck ')).sort(),
    );
  });

  it('is what the platform extension prints when it stops the runtime', () => {
    const src = join(repo, 'packages/platform-extension/src');
    const printed = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
      .map((file) => readFileSync(join(src, file), 'utf8'))
      .filter((text) => text.includes("from './runtime-stop.js'"))
      .flatMap((text) =>
        [...text.matchAll(/\bstop\('(\w+)', (?:'(\w+)'|reason)\)/g)].flatMap(
          ([, check, literal]) => {
            const reasons = literal
              ? [literal]
              : [...text.matchAll(/\breason = '(\w+)'/g)].map(([, reason]) => reason);
            return reasons.map(
              (reason) => `nexttime-runtime check=${check} result=fail reason=${reason}`,
            );
          },
        ),
      );
    expect(printed.sort()).toEqual(
      CONTAINER_CHECK_LINES.filter((line) => line.startsWith('nexttime-runtime ')).sort(),
    );
  });
});
