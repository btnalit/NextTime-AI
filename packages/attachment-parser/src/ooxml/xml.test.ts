import { ATTACHMENT_PARSER_LIMITS } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { ParseFailure, overLimit } from '../failure.js';
import { xmlReader } from './xml.js';

interface Seen {
  events: string[];
  text: string;
}

/** Feeds `chunks` to a reader and returns what its handlers saw, or the failure's reason. */
function read(chunks: Buffer[]): Seen | string {
  const seen: Seen = { events: [], text: '' };
  const reader = xmlReader({
    open: (element) => {
      seen.events.push(
        `<${element.name}${element.attr('val') ? ` val=${element.attr('val')}` : ''}>`,
      );
    },
    close: (name) => {
      seen.events.push(`</${name}>`);
    },
    text: (text) => {
      seen.text += text;
    },
  });
  try {
    for (const chunk of chunks) reader.write(chunk);
    reader.end();
  } catch (error) {
    if (error instanceof ParseFailure) return error.reason;
    throw error;
  }
  return seen;
}

const utf8 = (xml: string): Buffer[] => [Buffer.from(xml, 'utf8')];

describe('the XML reader (design §5, §6.3)', () => {
  it('matches elements and attributes by local name, whatever their prefix', () => {
    const seen = read(
      utf8('<w:document xmlns:w="u"><w:p><x:t w:val="1">a</x:t><b val="2"/></w:p></w:document>'),
    );
    expect(seen).toEqual({
      events: [
        '<document>',
        '<p>',
        '<t val=1>',
        '</t>',
        '<b val=2>',
        '</b>',
        '</p>',
        '</document>',
      ],
      text: 'a',
    });
  });

  it('gives CDATA as text and expands only the predefined and character entities', () => {
    expect(read(utf8('<a><![CDATA[<x> & y]]>&lt;&amp;&#x4E2D;&#25991;</a>'))).toMatchObject({
      text: '<x> & y<&中文',
    });
  });

  it('decodes UTF-8 with or without its byte-order mark, and UTF-16 by its mark', () => {
    const xml = '<?xml version="1.0"?><a>中文 é</a>';
    expect(read(utf8(xml))).toMatchObject({ text: '中文 é' });
    expect(
      read([Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(xml)])]),
    ).toMatchObject({ text: '中文 é' });
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]);
    expect(read([le])).toMatchObject({ text: '中文 é' });
    const be = Buffer.from(le);
    be.swap16();
    expect(read([be])).toMatchObject({ text: '中文 é' });
  });

  it('decodes a character split across chunks', () => {
    const bytes = Buffer.from('<a>中文</a>', 'utf8');
    const chunks = [...bytes].map((byte) => Buffer.from([byte]));
    expect(read(chunks)).toMatchObject({ text: '中文' });
  });

  it('is damaged for bytes that do not decode, even at the very end', () => {
    expect(read([Buffer.from([0x3c, 0x61, 0x3e, 0xff, 0x3c, 0x2f, 0x61, 0x3e])])).toBe('damaged');
    expect(read([Buffer.from('<a>x</a>'), Buffer.from([0xe4, 0xb8])])).toBe('damaged');
  });

  it('is damaged for a document type declaration, with or without entities', () => {
    expect(read(utf8('<!DOCTYPE a><a/>'))).toBe('damaged');
    expect(
      read(utf8('<!DOCTYPE a [<!ENTITY x "xxxxxxxxxx"><!ENTITY y "&x;&x;&x;">]><a>&y;</a>')),
    ).toBe('damaged');
  });

  it('is damaged for an entity it does not know, and for XML that is not well-formed', () => {
    expect(read(utf8('<a>&nbsp;</a>'))).toBe('damaged');
    expect(read(utf8('<a><b></a>'))).toBe('damaged');
    expect(read(utf8('<a>'))).toBe('damaged');
    expect(read(utf8('<a/><b/>'))).toBe('damaged');
    expect(read(utf8(''))).toBe('damaged');
    expect(read([])).toBe('damaged');
  });

  it(`reads nesting up to xmlDepth (${ATTACHMENT_PARSER_LIMITS.xmlDepth}) and is damaged past it`, () => {
    const nested = (depth: number) => utf8(`${'<a>'.repeat(depth)}x${'</a>'.repeat(depth)}`);
    expect(read(nested(ATTACHMENT_PARSER_LIMITS.xmlDepth))).toMatchObject({ text: 'x' });
    expect(read(nested(ATTACHMENT_PARSER_LIMITS.xmlDepth + 1))).toBe('damaged');
    // Siblings do not add up: depth is how deep, not how many.
    const wide = utf8(`<r>${'<a><b/></a>'.repeat(ATTACHMENT_PARSER_LIMITS.xmlDepth * 2)}</r>`);
    expect(read(wide)).toMatchObject({ text: '' });
  });

  it('passes on what a handler threw', () => {
    const reader = xmlReader({
      text: () => {
        throw overLimit();
      },
    });
    expect(() => reader.write(Buffer.from('<a>x</a>'))).toThrow(
      expect.objectContaining({ reason: 'over_limit' }),
    );
  });
});
