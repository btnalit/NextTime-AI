import { describe, expect, it } from 'vitest';
import { REDACTED, redactSuspectedSecrets } from '../../governance/redaction/index.js';
import { scrubGraphProperties } from './scrub-properties.js';

/** Synthetic — `.gitleaks.toml` allows `abcdefghijklmnopqrstuvwxyz`. */
const SECRET = 'FAKEabcdefghijklmnopqrstuvwxyz';

describe('scrubGraphProperties — the audit copy’s rule', () => {
  it('a property that is JSON text is read as JSON text, as the audit copy reads it (legacy 1011)', () => {
    const properties = {
      name: 'db-1',
      output: JSON.stringify({ stdout: `a\nBearer ${SECRET}\nb`, code: 0 }),
      config: JSON.stringify({ host: 'db', handle: 4321 }),
    };
    const scrubbed = scrubGraphProperties(properties);
    expect(scrubbed.properties).toEqual({
      name: 'db-1',
      output: JSON.stringify({ stdout: `a\nBearer ${REDACTED}\nb`, code: 0 }),
      config: JSON.stringify({ host: 'db', handle: REDACTED }),
    });
    expect(scrubbed.redactedValues).toBe(2);
    const audited = redactSuspectedSecrets(properties, { secretFields: true });
    expect(scrubbed.properties).toEqual(audited.value);
    expect(scrubbed.redactedValues).toBe(audited.count);
    // Idempotent: a second pass replaces nothing.
    expect(scrubGraphProperties(scrubbed.properties)).toEqual({
      properties: scrubbed.properties,
      redactedValues: 0,
    });
  });
});
