import { ATTACHMENT_PARSER_LIMITS } from '@nexttime/shared';
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import { ParseFailure, damaged, overLimit } from '../failure.js';

/**
 * An Office file's ZIP container (design §5, §6.3), read so that a file cannot make the reader
 * unpack more than the limits allow: the entry count is checked from the central directory before
 * any entry is read; a part is opened only when a reader asks for it by name, after its declared
 * size is checked against `partBytes` and, with the parts read before it, `partsTotalBytes`; and
 * `yauzl` checks while unpacking that no entry gives more than it declared. Images, embedded
 * objects and macros are never unpacked — no reader asks for them.
 */
export interface OfficeZip {
  /** Whether the container has a part of this name (OPC part names: case-insensitive). */
  has(partName: string): boolean;
  /**
   * Unpacks the part, handing its bytes to `onChunk` as they come; rejects with what `onChunk`
   * threw (a reader's `ParseFailure`), `over_limit` past a limit, or `damaged` for a part that is
   * missing, encrypted, or broken.
   */
  read(partName: string, onChunk: (chunk: Buffer) => void): Promise<void>;
  close(): void;
}

/** A part name as a ZIP entry name: OPC names start with `/` and may be percent-encoded. */
function entryKey(partName: string): string {
  let name = partName.startsWith('/') ? partName.slice(1) : partName;
  if (name.includes('%')) {
    try {
      name = decodeURIComponent(name);
    } catch {
      throw damaged();
    }
  }
  return name.toLowerCase();
}

function fromBuffer(bytes: Buffer): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(
      bytes,
      { lazyEntries: true, validateEntrySizes: true, decodeStrings: true, strictFileNames: false },
      (err, zipfile) => (err || !zipfile ? reject(damaged()) : resolve(zipfile)),
    );
  });
}

/** Reads the central directory: every entry by its lower-cased name. Two entries whose names
 *  differ only in case (or not at all) make the file `damaged`: which one a reader means would be
 *  ambiguous, and another program might pick the other. */
function listEntries(zipfile: ZipFile): Promise<Map<string, Entry>> {
  return new Promise((resolve, reject) => {
    const entries = new Map<string, Entry>();
    zipfile.on('entry', (entry: Entry) => {
      if (!entry.fileName.endsWith('/')) {
        const key = entry.fileName.toLowerCase();
        if (entries.has(key)) {
          zipfile.close();
          reject(damaged());
          return;
        }
        entries.set(key, entry);
      }
      zipfile.readEntry();
    });
    zipfile.on('end', () => resolve(entries));
    zipfile.on('error', () => reject(damaged()));
    zipfile.readEntry();
  });
}

export async function openOfficeZip(bytes: Buffer): Promise<OfficeZip> {
  const zipfile = await fromBuffer(bytes);
  if (zipfile.entryCount > ATTACHMENT_PARSER_LIMITS.zipEntries) {
    zipfile.close();
    throw overLimit();
  }
  const entries = await listEntries(zipfile);
  let declaredTotal = 0;

  return {
    has: (partName) => entries.has(entryKey(partName)),
    read(partName, onChunk) {
      const entry = entries.get(entryKey(partName));
      if (entry === undefined || entry.isEncrypted()) return Promise.reject(damaged());
      if (entry.uncompressedSize > ATTACHMENT_PARSER_LIMITS.partBytes) {
        return Promise.reject(overLimit());
      }
      declaredTotal += entry.uncompressedSize;
      if (declaredTotal > ATTACHMENT_PARSER_LIMITS.partsTotalBytes) {
        return Promise.reject(overLimit());
      }
      return new Promise<void>((resolve, reject) => {
        zipfile.openReadStream(entry, (err, stream) => {
          if (err || !stream) {
            reject(damaged());
            return;
          }
          let failed = false;
          stream.on('data', (chunk: Buffer) => {
            if (failed) return;
            try {
              onChunk(chunk);
            } catch (thrown) {
              failed = true;
              stream.destroy();
              reject(thrown instanceof ParseFailure ? thrown : damaged());
            }
          });
          stream.on('error', () => {
            if (failed) return;
            failed = true;
            reject(damaged());
          });
          stream.on('end', () => {
            if (!failed) resolve();
          });
        });
      });
    },
    close: () => zipfile.close(),
  };
}
