import { TextDecoder } from 'node:util';
import { ATTACHMENT_PARSER_LIMITS } from '@nexttime/shared';
import { SaxesParser, type SaxesTagPlain } from 'saxes';
import { damaged } from '../failure.js';

/** An element as a reader sees it: its local name (the part after any prefix — the design matches
 *  by local name, so the ISO Strict variants read too) and its attributes by local name. */
export interface XmlElement {
  readonly name: string;
  attr(localName: string): string | undefined;
}

export interface XmlHandlers {
  open?(element: XmlElement): void;
  close?(name: string): void;
  text?(text: string): void;
}

const localName = (qualified: string): string => {
  const colon = qualified.indexOf(':');
  return colon === -1 ? qualified : qualified.slice(colon + 1);
};

function elementOf(tag: SaxesTagPlain): XmlElement {
  const attributes = tag.attributes;
  return {
    name: localName(tag.name),
    attr(wanted) {
      for (const key of Object.keys(attributes)) {
        if (localName(key) === wanted) return attributes[key];
      }
      return undefined;
    },
  };
}

/** The decoder for a part's bytes: UTF-16 when it starts with that byte-order mark, else UTF-8. A
 *  byte sequence that is not valid in it makes the file `damaged`. */
function decoderFor(first: Buffer): TextDecoder {
  if (first[0] === 0xff && first[1] === 0xfe) return new TextDecoder('utf-16le', { fatal: true });
  if (first[0] === 0xfe && first[1] === 0xff) return new TextDecoder('utf-16be', { fatal: true });
  return new TextDecoder('utf-8', { fatal: true });
}

/**
 * An XML reader fed a part's bytes as they are unpacked (design §5, §6.3): nothing holds the whole
 * part. `saxes` never expands a DTD's entities; a document type declaration at all makes the file
 * `damaged` (Office never writes one), as does nesting past `ATTACHMENT_PARSER_LIMITS.xmlDepth`, a
 * well-formedness error, or bytes that do not decode. Whatever a handler throws passes through.
 */
export function xmlReader(handlers: XmlHandlers): { write(chunk: Buffer): void; end(): void } {
  const parser = new SaxesParser({ xmlns: false, position: false });
  let depth = 0;
  let decoder: TextDecoder | undefined;
  parser.on('error', () => {
    throw damaged();
  });
  parser.on('doctype', () => {
    throw damaged();
  });
  parser.on('opentag', (tag) => {
    depth += 1;
    if (depth > ATTACHMENT_PARSER_LIMITS.xmlDepth) throw damaged();
    handlers.open?.(elementOf(tag));
  });
  // `saxes` closes a self-closing element too, right after opening it.
  parser.on('closetag', (tag) => {
    depth -= 1;
    handlers.close?.(localName(tag.name));
  });
  if (handlers.text) {
    const onText = handlers.text;
    parser.on('text', (text) => onText(text));
    parser.on('cdata', (text) => onText(text));
  }

  const decode = (chunk: Buffer, stream: boolean): string => {
    try {
      decoder ??= decoderFor(chunk);
      return decoder.decode(chunk, { stream });
    } catch {
      throw damaged();
    }
  };
  return {
    write(chunk) {
      if (chunk.length === 0) return;
      parser.write(decode(chunk, true));
    },
    end() {
      if (decoder !== undefined) {
        const rest = decode(Buffer.alloc(0), false);
        if (rest !== '') parser.write(rest);
      }
      parser.close();
    },
  };
}
