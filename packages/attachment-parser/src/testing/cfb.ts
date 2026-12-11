/**
 * A minimal OLE compound file (MS-CFB version 3) for tests (design §6.5): a header, one FAT
 * sector, one directory sector with the root and up to three streams under it — the shape an
 * encrypted Office file has (`EncryptionInfo`, `EncryptedPackage`) or an old `.doc` (`WordDocument`).
 */
export interface CfbOptions {
  /** The directory chain points back at itself. */
  loopDirectory?: boolean;
  /** The directory starts at a sector past the end of the file. */
  directoryOutOfRange?: boolean;
  /** The header's byte-order mark is wrong. */
  badByteOrder?: boolean;
  /** Put the streams in a storage under the root, not in the root itself. */
  nested?: boolean;
}

const SECTOR = 512;
const END_OF_CHAIN = 0xfffffffe;
const FREE = 0xffffffff;
const FAT_SECTOR = 0xfffffffd;
const NO_STREAM = 0xffffffff;

function entry(name: string, type: number, child: number, right: number): Buffer {
  const buffer = Buffer.alloc(128);
  const encoded = Buffer.from(`${name}\0`, 'utf16le');
  encoded.copy(buffer, 0);
  buffer.writeUInt16LE(encoded.length, 0x40);
  buffer.writeUInt8(type, 0x42);
  buffer.writeUInt32LE(NO_STREAM, 0x44);
  buffer.writeUInt32LE(right, 0x48);
  buffer.writeUInt32LE(child, 0x4c);
  return buffer;
}

export function cfb(streams: readonly string[], options: CfbOptions = {}): Buffer {
  if (streams.length > 3 || (options.nested && streams.length > 2)) {
    throw new Error('at most three directory entries under the root');
  }
  const header = Buffer.alloc(SECTOR, 0);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0);
  header.writeUInt16LE(0x3e, 0x18);
  header.writeUInt16LE(3, 0x1a);
  header.writeUInt16LE(options.badByteOrder ? 0xfeff : 0xfffe, 0x1c);
  header.writeUInt16LE(9, 0x1e);
  header.writeUInt16LE(6, 0x20);
  header.writeUInt32LE(1, 0x2c);
  header.writeUInt32LE(options.directoryOutOfRange ? 99 : 1, 0x30);
  header.writeUInt32LE(4096, 0x38);
  header.writeUInt32LE(END_OF_CHAIN, 0x3c);
  header.writeUInt32LE(END_OF_CHAIN, 0x44);
  header.writeUInt32LE(0, 0x4c);
  for (let at = 1; at < 109; at += 1) header.writeUInt32LE(FREE, 0x4c + at * 4);

  const fat = Buffer.alloc(SECTOR, 0xff);
  fat.writeUInt32LE(FAT_SECTOR, 0);
  fat.writeUInt32LE(options.loopDirectory ? 1 : END_OF_CHAIN, 4);

  const entries: Buffer[] = [];
  if (options.nested) {
    entries.push(entry('Root Entry', 5, 1, NO_STREAM));
    entries.push(entry('Storage', 1, streams.length > 0 ? 2 : NO_STREAM, NO_STREAM));
    streams.forEach((name, index) => {
      entries.push(entry(name, 2, NO_STREAM, index + 1 < streams.length ? index + 3 : NO_STREAM));
    });
  } else {
    entries.push(entry('Root Entry', 5, streams.length > 0 ? 1 : NO_STREAM, NO_STREAM));
    streams.forEach((name, index) => {
      entries.push(entry(name, 2, NO_STREAM, index + 1 < streams.length ? index + 2 : NO_STREAM));
    });
  }
  const directory = Buffer.alloc(SECTOR, 0);
  Buffer.concat(entries).copy(directory, 0);
  return Buffer.concat([header, fat, directory]);
}
