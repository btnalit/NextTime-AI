import { describe, expect, it } from 'vitest';
import {
  UPSTREAM_ERROR_BODY_MAX_BYTES,
  oversizedUpstreamErrorBody,
  scrubUpstreamErrorBody,
  upstreamErrorClassification,
} from './upstream-error-body.js';

/** Synthetic key, and an alphabet-spelled token-like run (`.gitleaks.toml`). */
const REAL_KEY = 'sk-real-anthropic-key';
const OTHER = 'abcdefghijklmnopqrstuvwxyz0123';

describe('scrubUpstreamErrorBody (review of #549, B5)', () => {
  it('keeps a JSON error body the same JSON, its classification fields intact', () => {
    const body = JSON.stringify({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: `x-api-key ${REAL_KEY} was rejected; also saw token ${OTHER}`,
        details: [{ header: `Bearer ${REAL_KEY}` }],
      },
      request_id: 'req_0123456789abcdefghijklmnop',
    });
    const parsed = JSON.parse(scrubUpstreamErrorBody(body, REAL_KEY));
    expect(parsed).toEqual({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'x-api-key *** was rejected; also saw token ***',
        details: [{ header: 'Bearer ***' }],
      },
      request_id: 'req_0123456789abcdefghijklmnop',
    });
  });

  it('replaces the real key even in a classification field, and in a key name', () => {
    const body = JSON.stringify({ error: { code: `bad_${REAL_KEY}`, [REAL_KEY]: 1 } });
    const out = scrubUpstreamErrorBody(body, REAL_KEY);
    expect(out).not.toContain(REAL_KEY);
    expect(JSON.parse(out)).toEqual({ error: { code: 'bad_***', '***': 1 } });
  });

  it('scrubs a body that is not JSON as text, without truncating it', () => {
    const text = `<html>upstream failed for key ${REAL_KEY}</html>${' '.repeat(500)}end`;
    const out = scrubUpstreamErrorBody(text, REAL_KEY);
    expect(out).not.toContain(REAL_KEY);
    expect(out.endsWith('end')).toBe(true);
  });

  it('says what happened to a body past the bound, in the provider error shape', () => {
    expect(JSON.parse(oversizedUpstreamErrorBody())).toEqual({
      error: {
        type: 'upstream_error',
        message: `the provider's error response was larger than ${UPSTREAM_ERROR_BODY_MAX_BYTES / 1024} KiB and was not forwarded`,
      },
    });
  });
});

describe('upstreamErrorClassification (legacy 1191)', () => {
  const read = (body: unknown) => upstreamErrorClassification(JSON.stringify(body), REAL_KEY);

  it("reads the provider's own type and code, inside `error` or beside it", () => {
    expect(
      read({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'the conversation' },
      }),
    ).toEqual({ errorType: 'invalid_request_error' });
    expect(
      read({ error: { type: 'invalid_request_error', code: 'context_length_exceeded' } }),
    ).toEqual({ errorType: 'invalid_request_error', errorCode: 'context_length_exceeded' });
    expect(read({ error: 'refused', type: 'bad_request', code: null })).toEqual({
      errorType: 'bad_request',
    });
  });

  it('says only that something else was there', () => {
    for (const value of [
      REAL_KEY,
      `bad_${REAL_KEY}`,
      OTHER,
      'no such model: the conversation said so',
      'BadRequest',
      'invalid-request-error',
      'error_1210',
      'a'.repeat(41),
      1210,
      '',
      false,
      { type: 'nested' },
      ['invalid_request_error'],
    ]) {
      expect(read({ error: { type: value, code: value } })).toEqual({
        errorType: 'other',
        errorCode: 'other',
      });
    }
    // A key that happens to be spelled like a classification.
    expect(upstreamErrorClassification('{"error":{"type":"letterskey"}}', 'letterskey')).toEqual({
      errorType: 'other',
    });
  });

  it('has nothing to say about a body that is not a JSON object', () => {
    for (const text of ['<html>bad gateway</html>', '', 'null', '"overloaded_error"', '[1]']) {
      expect(upstreamErrorClassification(text, REAL_KEY)).toEqual({});
    }
  });
});
