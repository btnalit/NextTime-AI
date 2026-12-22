import { describe, expect, it } from 'vitest';
import { reportedAsRead, taskResultAsRead } from './as-read.js';

describe('a Worker’s report as read (legacy 192)', () => {
  it('masks every value under a secret-named field, and shows the settings that govern credentials', () => {
    const output = {
      db: { host: 'db-1', port: 5432, password: 'plain-word-1' },
      apiKeys: ['k-1', 'k-2'],
      policy: { credentialKind: 'shared', passwordMinLength: 12, passwordRequired: true },
    };
    const masked = {
      db: { host: 'db-1', port: 5432, password: '[redacted]' },
      apiKeys: ['[redacted]', '[redacted]'],
      policy: { credentialKind: 'shared', passwordMinLength: 12, passwordRequired: true },
    };
    expect(reportedAsRead(output)).toEqual(masked);
    expect(taskResultAsRead({ summary: 'done', output })).toEqual({
      summary: 'done',
      output: masked,
    });
    // The report itself is what the next step works on.
    expect(output.db.password).toBe('plain-word-1');
  });

  it('reads the proposal half as the drafts it became: a declared field is not a value, a credential is', () => {
    const paramsSchema = { type: 'object', properties: { password: { type: 'string' } } };
    const token = `ghp_${'A1b2C3d4E5'.repeat(4)}`;
    const read = taskResultAsRead({
      summary: 'proposed one',
      proposedSkill: { name: 'login', body: `use ${token}`, credentials: 'the gate’s own' },
      proposedOperations: [{ operation: { params_schema: paramsSchema } }],
    });
    expect(read).toEqual({
      summary: 'proposed one',
      proposedSkill: { name: 'login', body: 'use [redacted]', credentials: 'the gate’s own' },
      proposedOperations: [{ operation: { params_schema: paramsSchema } }],
    });
  });

  it('keeps a result that is no report as it is: null, a list, text', () => {
    expect(taskResultAsRead(null)).toBeNull();
    expect(taskResultAsRead(undefined)).toBeUndefined();
    expect(taskResultAsRead('done')).toBe('done');
    expect(taskResultAsRead([{ password: 'plain-word-1' }])).toEqual([{ password: '[redacted]' }]);
  });
});
