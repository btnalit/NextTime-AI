import {
  ATTACHMENT_PARSER_PROTOCOL_VERSION,
  type AttachmentParseFailure,
  type AttachmentParseResult,
  type AttachmentParseUnit,
  type AttachmentParserCategory,
  attachmentParseResultSchemaFor,
} from '@nexttime/shared';
import { EncryptedFile, ParseFailure, TextBudget, damaged } from './failure.js';
import { hasEncryptedPackage, isCompoundFile } from './ooxml/cfb.js';
import { readDocx } from './ooxml/docx.js';
import { readXlsx } from './ooxml/xlsx.js';
import { openOfficeZip } from './ooxml/zip.js';

/** A ZIP's first local file header, or the end record of an empty one. */
const isZip = (bytes: Buffer): boolean =>
  bytes.length >= 4 &&
  bytes[0] === 0x50 &&
  bytes[1] === 0x4b &&
  ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06));

async function readOffice(
  bytes: Buffer,
  category: 'document' | 'table',
  budget: TextBudget,
): Promise<AttachmentParseUnit[]> {
  // An encrypted Office file is an OLE compound file holding the encrypted package; an old
  // binary `.doc` or `.xls` renamed is one too, without it.
  if (isCompoundFile(bytes)) {
    if (hasEncryptedPackage(bytes)) throw new EncryptedFile();
    throw damaged();
  }
  if (!isZip(bytes)) throw damaged();
  const zip = await openOfficeZip(bytes);
  try {
    return category === 'document' ? await readDocx(zip, budget) : await readXlsx(zip, budget);
  } finally {
    zip.close();
  }
}

const answer = (
  outcome: AttachmentParseResult['outcome'],
  reason: AttachmentParseFailure | null = null,
  units: AttachmentParseUnit[] = [],
): AttachmentParseResult => ({
  protocol: ATTACHMENT_PARSER_PROTOCOL_VERSION,
  outcome,
  reason,
  units,
});

/**
 * The answer for one file of `category` (design §6.2): its units, `encrypted`, or `unreadable`
 * with why. Whatever a reader or a library throws that is not one of the parser's own failures is
 * `damaged`; its message is never kept (I-AP6). The answer is checked against the protocol before
 * it is given — one that would not pass the kernel's check (no units, numbering off) is `damaged`.
 */
export async function readAttachment(
  bytes: Buffer,
  category: AttachmentParserCategory,
): Promise<AttachmentParseResult> {
  const budget = new TextBudget();
  let units: AttachmentParseUnit[];
  try {
    if (category === 'pdf') {
      const { readPdf } = await import('./pdf.js');
      units = await readPdf(bytes, budget);
    } else {
      units = await readOffice(bytes, category, budget);
    }
  } catch (error) {
    if (error instanceof EncryptedFile) return answer('encrypted');
    if (error instanceof ParseFailure) return answer('unreadable', error.reason);
    return answer('unreadable', 'damaged');
  }
  const parsed = answer('parsed', null, units);
  return attachmentParseResultSchemaFor(category).safeParse(parsed).success
    ? parsed
    : answer('unreadable', 'damaged');
}
