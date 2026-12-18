import { describe, expect, it } from 'vitest';
import {
  processingErrorLogEntry,
  processingErrorLogFields,
  refusedWhatWasRead,
} from './processing.js';

// Credentials review of #1774 (attachment-processing-error-row-detail-in-logs): a constraint that
// fails while a parsed file is settled carries the row in `detail` ("Failing row contains (…)"),
// a worksheet's name or a segment's text among it, and the kernel's stdout log is readable from
// inside the platform (`container.logs_tail`). What a processing error logs is its kind alone.
describe('processingErrorLogFields', () => {
  const NAME = 'Q4 layoffs';

  function constraintFailure(): Error {
    const err = new Error(
      'new row for relation "attachment_units" violates check constraint "attachment_units_name_rule"',
    ) as Error & Record<string, unknown>;
    err.name = 'error';
    Object.assign(err, {
      code: '23514',
      severity: 'ERROR',
      detail: `Failing row contains (w, a, sheet, 2, ${NAME}, 1, 3).`,
      where: `SQL statement "insert into attachment_units values ('${NAME}')"`,
      hint: `check ${NAME}`,
      internalQuery: `select '${NAME}'`,
      schema: 'public',
      table: 'attachment_units',
      column: 'name',
      constraint: 'attachment_units_name_rule',
      routine: 'ExecConstraints',
    });
    err.stack = `error: ${err.message} ${NAME}\n    at settle (processing.ts:1:1)\n    at run (processing.ts:2:2)`;
    return err;
  }

  it('keeps the kind and where in the code, and no word of the row', () => {
    const fields = processingErrorLogFields(constraintFailure());
    expect(fields).toEqual({
      name: 'error',
      code: '23514',
      table: 'attachment_units',
      column: 'name',
      constraint: 'attachment_units_name_rule',
      frames: '    at settle (processing.ts:1:1)\n    at run (processing.ts:2:2)',
    });
    expect(JSON.stringify(fields)).not.toContain(NAME);
  });

  it('keeps a bug’s name and frames, not its message', () => {
    const err = new TypeError(`Cannot read properties of undefined (reading '${NAME}')`);
    const fields = processingErrorLogFields(err);
    expect(fields.name).toBe('TypeError');
    expect(fields.code).toBeUndefined();
    expect(fields.frames).toMatch(/^\s+at /);
    expect(JSON.stringify(fields)).not.toContain(NAME);
  });

  it('skips a message whose own lines look like frames', () => {
    const err = new Error(`first\n    at ${NAME} (sheet:1:1)`);
    const fields = processingErrorLogFields(err);
    expect(fields.frames).toMatch(/^\s+at /);
    expect(JSON.stringify(fields)).not.toContain(NAME);
  });

  it('reads something thrown that is not an error as its type alone', () => {
    expect(processingErrorLogFields(`thrown ${NAME}`)).toEqual({ name: 'string' });
    expect(processingErrorLogFields(null)).toEqual({ name: 'null' });
    expect(processingErrorLogFields({ detail: NAME, code: 7 })).toEqual({ name: 'object' });
  });

  it('drops a non-string field and a field longer than an identifier', () => {
    const err = Object.assign(new Error('x'), {
      code: 23514,
      table: `t${'x'.repeat(80)}`,
      constraint: `has space ${NAME}`,
    });
    const fields = processingErrorLogFields(err);
    expect(fields.code).toBeUndefined();
    expect(fields.table).toBeUndefined();
    expect(fields.constraint).toBeUndefined();
  });
});

// Kernel review of #1774 (at4c-processing-error-log-ids): which file failed is what a maintainer
// looks for next, and its ids are not its content.
describe('processingErrorLogEntry', () => {
  const candidate = {
    workspaceId: '11111111-1111-4111-8111-111111111111',
    attachmentId: '22222222-2222-4222-8222-222222222222',
    uploadedBy: '33333333-3333-4333-8333-333333333333',
  };

  it('names the attachment and its workspace beside the error’s kind, never who uploaded it', () => {
    const err = Object.assign(new Error('boom Q4 layoffs'), {
      code: '23514',
      detail: 'Q4 layoffs',
    });
    const entry = processingErrorLogEntry(err, candidate);
    expect(entry).toEqual({
      workspaceId: candidate.workspaceId,
      attachmentId: candidate.attachmentId,
      error: processingErrorLogFields(err),
    });
    expect(JSON.stringify(entry)).not.toContain('Q4 layoffs');
    expect(JSON.stringify(entry)).not.toContain(candidate.uploadedBy);
  });

  it('is the error’s kind alone for a sweep’s scan, which has no attachment', () => {
    const err = new TypeError('x');
    expect(processingErrorLogEntry(err)).toEqual({ error: processingErrorLogFields(err) });
  });
});

// Legacy 1059 (kernel and credentials review of #1815): what counts towards failing an attachment
// is the database refusing what was read from it, never an error that says nothing of the file —
// failing it releases its content, which cannot be undone.
describe('refusedWhatWasRead', () => {
  const coded = (code: unknown) => Object.assign(new Error('x'), { code });

  it('is a data exception, a constraint or a program limit', () => {
    for (const code of ['22001', '22021', '22P02', '23505', '23514', '54000', '54001']) {
      expect(refusedWhatWasRead(coded(code)), code).toBe(true);
    }
  });

  it('is not a lost connection, a deadlock, too many connections, a shutdown, a wrong query or no SQLSTATE', () => {
    for (const code of [
      '08006',
      '40001',
      '40P01',
      '53300',
      '57P01',
      '42P01',
      'XX000',
      '2200',
      '220011',
      'E54000',
      'ERR_23505',
      'ECONNRESET',
      'ERR_STREAM',
      22001,
      undefined,
    ]) {
      expect(refusedWhatWasRead(coded(code)), String(code)).toBe(false);
    }
    expect(refusedWhatWasRead(new TypeError('x'))).toBe(false);
    // Only an Error carries one: a thrown object is not the database's.
    expect(refusedWhatWasRead({ code: '23514' })).toBe(false);
    expect(refusedWhatWasRead(null)).toBe(false);
  });
});
