import { posix } from 'node:path';
import { damaged } from '../failure.js';
import { type XmlHandlers, xmlReader } from './xml.js';
import type { OfficeZip } from './zip.js';

/**
 * The Open Packaging Conventions parts of an Office file that tell a reader where things are: the
 * content types (which part is the document or the workbook) and the relationships (which parts
 * belong to it). Everything is matched by local name (design §8).
 */

/** Reads one XML part of the container as it unpacks. */
export async function readXmlPart(
  zip: OfficeZip,
  partName: string,
  handlers: XmlHandlers,
): Promise<void> {
  const reader = xmlReader(handlers);
  await zip.read(partName, (chunk) => reader.write(chunk));
  reader.end();
}

const MAIN_TYPES = {
  document: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
  table: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
} as const;

/** A content type that makes a part some Office file's main part — a document, a workbook, a
 *  presentation, their templates and macro-enabled forms, a binary workbook. */
const isMainType = (type: string): boolean => /\.main(\+xml)?$/i.test(type.trim());

/** A content type of a macro project: a file that carries one is not a plain document or workbook. */
const isMacroType = (type: string): boolean => /vbaProject|macroEnabled/i.test(type);

/**
 * The main part of an Office file of `category` (design §8 类型核对): `[Content_Types].xml` must name
 * exactly one main part, of the plain type for that category — not a template, not macro-enabled,
 * not the other category's (a `.docx` that is a workbook) — and no macro project at all. Anything
 * else is `damaged`.
 */
export async function mainPart(zip: OfficeZip, category: keyof typeof MAIN_TYPES): Promise<string> {
  const mains: { partName: string; type: string }[] = [];
  let macros = false;
  await readXmlPart(zip, '[Content_Types].xml', {
    open(element) {
      const type = element.attr('ContentType') ?? '';
      if (isMacroType(type)) macros = true;
      if (element.name !== 'Override') return;
      const partName = element.attr('PartName');
      if (partName !== undefined && isMainType(type)) mains.push({ partName, type: type.trim() });
    },
  });
  const [main] = mains;
  if (macros || main === undefined || mains.length > 1 || main.type !== MAIN_TYPES[category]) {
    throw damaged();
  }
  if (!zip.has(main.partName)) throw damaged();
  return main.partName.startsWith('/') ? main.partName : `/${main.partName}`;
}

export interface Relationship {
  readonly id: string;
  /** The relationship type's last path segment (`worksheet`, `sharedStrings`, `styles`, …): the
   *  transitional and Strict type URIs differ before it, not in it. */
  readonly kind: string;
  /** The target part's name, resolved against the source part (absolute, starting with `/`). */
  readonly target: string;
}

/** The relationships of `partName` from its `_rels/<name>.rels` part (none if it has none).
 *  External targets (links out of the file) are left out: nothing outside the file is read. */
export async function relationshipsOf(zip: OfficeZip, partName: string): Promise<Relationship[]> {
  const dir = posix.dirname(partName);
  const relsPart = posix.join(dir, '_rels', `${posix.basename(partName)}.rels`);
  if (!zip.has(relsPart)) return [];
  const relationships: Relationship[] = [];
  await readXmlPart(zip, relsPart, {
    open(element) {
      if (element.name !== 'Relationship') return;
      const id = element.attr('Id');
      const type = element.attr('Type');
      const target = element.attr('Target');
      if (id === undefined || type === undefined || target === undefined) throw damaged();
      if ((element.attr('TargetMode') ?? '').toLowerCase() === 'external') return;
      const kind = type.slice(type.lastIndexOf('/') + 1);
      const resolved = target.startsWith('/')
        ? posix.normalize(target)
        : posix.normalize(posix.join(dir, target));
      relationships.push({ id, kind, target: resolved });
    },
  });
  return relationships;
}
