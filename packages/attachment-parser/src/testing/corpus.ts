import { readFileSync } from 'node:fs';
import {
  ATTACHMENT_PARSER_LIMITS,
  type AttachmentParseFailure,
  type AttachmentParserCategory,
} from '@nexttime/shared';
import { docx, wordDocument, xlsx } from './office.js';
import { zip } from './zip.js';

/**
 * The malformed inputs of design §6.5: each must end `unreadable` with `reason`, within the limits,
 * and leave the parent running. One list for the unit test (`fixtures.test.ts`, the readers alone)
 * and the container probe (`probe/run.mjs`, the same bytes through the real service).
 */
export interface MalformedCase {
  name: string;
  bytes: Buffer;
  category: AttachmentParserCategory;
  reason: AttachmentParseFailure;
}

/** The office-suite samples (`test/fixtures/`, README there). */
export const FIXTURES = new URL('../../test/fixtures/', import.meta.url);
export const fixture = (name: string): Buffer => readFileSync(new URL(name, FIXTURES));

export function malformedCorpus(): MalformedCase[] {
  const valid = docx({ document: wordDocument('<w:p><w:r><w:t>x</w:t></w:r></w:p>') });
  const document = (body: string) => docx({ document: `<?xml version="1.0"?>${body}` });
  return [
    {
      name: 'a .docx cut short',
      bytes: valid.subarray(0, valid.length - 30),
      category: 'document',
      reason: 'damaged',
    },
    {
      name: 'a .xlsx cut short',
      bytes: xlsx({ sheets: [{ name: 'S', rows: '' }] }).subarray(0, 200),
      category: 'table',
      reason: 'damaged',
    },
    {
      name: 'a PDF cut short',
      bytes: fixture('sample.pdf').subarray(0, 4000),
      category: 'pdf',
      reason: 'damaged',
    },
    {
      name: 'a ZIP entry larger than it declares',
      bytes: zip([
        { name: '[Content_Types].xml', data: '<Types/>'.repeat(1000), declaredSize: 10 },
      ]),
      category: 'document',
      reason: 'damaged',
    },
    {
      name: 'a ZIP past zipEntries',
      bytes: zip(
        Array.from({ length: ATTACHMENT_PARSER_LIMITS.zipEntries + 1 }, (_, n) => ({
          name: `p${n}`,
          data: '',
          deflate: false,
        })),
      ),
      category: 'document',
      reason: 'over_limit',
    },
    {
      name: 'XML with DTD entities',
      bytes: document(
        '<!DOCTYPE d [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;">]><d>&b;</d>',
      ),
      category: 'document',
      reason: 'damaged',
    },
    {
      name: 'XML nested 300 deep',
      bytes: document(`${'<w:p>'.repeat(300)}${'</w:p>'.repeat(300)}`),
      category: 'document',
      reason: 'damaged',
    },
    {
      name: 'random bytes after a ZIP signature',
      bytes: withSignature('PK\u0003\u0004'),
      category: 'document',
      reason: 'damaged',
    },
    {
      name: 'random bytes after a PDF signature',
      bytes: withSignature('%PDF-1.7\n'),
      category: 'pdf',
      reason: 'damaged',
    },
    {
      name: 'random bytes after a compound file signature',
      bytes: withSignature('ÐÏ\u0011à¡±\u001aá'),
      category: 'table',
      reason: 'damaged',
    },
  ];
}

/** 64 KiB of fixed pseudo-random bytes (the same on every run) after `signature`. */
export function withSignature(signature: string): Buffer {
  const bytes = Buffer.alloc(64 * 1024);
  let state = 0x2545f491;
  for (let at = 0; at < bytes.length; at += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[at] = state & 0xff;
  }
  return Buffer.concat([Buffer.from(signature, 'latin1'), bytes]);
}
