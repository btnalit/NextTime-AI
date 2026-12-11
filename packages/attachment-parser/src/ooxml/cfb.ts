import { damaged } from '../failure.js';

/**
 * An OLE compound file (MS-CFB) — the container an encrypted `.docx` or `.xlsx` is in, and an old
 * binary `.doc` or `.xls` renamed. Only its directory is read, never a stream (design §8 加密):
 * whether the root storage holds an `EncryptedPackage` stream. Any structure that does not hold
 * together (a sector outside the file, a chain that loops, a bad header) makes it `damaged`.
 */

export const CFB_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

const HEADER_BYTES = 512;
const END_OF_CHAIN = 0xfffffffe;
const FREE_SECTOR = 0xffffffff;
const NO_STREAM = 0xffffffff;
const DIRECTORY_ENTRY_BYTES = 128;
const HEADER_DIFAT_ENTRIES = 109;
const TYPE_STREAM = 2;
const TYPE_ROOT = 5;

export function isCompoundFile(bytes: Buffer): boolean {
  return bytes.length >= CFB_SIGNATURE.length && bytes.subarray(0, 8).equals(CFB_SIGNATURE);
}

/** Whether the compound file's root storage holds a stream named `EncryptedPackage`: an Office
 *  file encrypted with a password (MS-OFFCRYPTO). */
export function hasEncryptedPackage(bytes: Buffer): boolean {
  if (!isCompoundFile(bytes) || bytes.length < HEADER_BYTES) throw damaged();
  const major = bytes.readUInt16LE(0x1a);
  const sectorShift = bytes.readUInt16LE(0x1e);
  if (bytes.readUInt16LE(0x1c) !== 0xfffe) throw damaged();
  if (!((major === 3 && sectorShift === 9) || (major === 4 && sectorShift === 12))) throw damaged();
  const sectorBytes = 1 << sectorShift;
  const sectorCount = Math.floor((bytes.length - sectorBytes) / sectorBytes);
  const entriesPerSector = sectorBytes / 4;

  const sector = (index: number): Buffer => {
    if (index >= sectorCount) throw damaged();
    const start = (index + 1) * sectorBytes;
    return bytes.subarray(start, start + sectorBytes);
  };

  // The FAT's own sectors: the first 109 listed in the header, the rest in the DIFAT chain.
  const fatSectorCount = bytes.readUInt32LE(0x2c);
  if (fatSectorCount > sectorCount) throw damaged();
  const fatSectors: number[] = [];
  for (let at = 0; at < HEADER_DIFAT_ENTRIES && fatSectors.length < fatSectorCount; at += 1) {
    fatSectors.push(bytes.readUInt32LE(0x4c + at * 4));
  }
  const seenDifat = new Set<number>();
  for (
    let next = bytes.readUInt32LE(0x44);
    fatSectors.length < fatSectorCount && next !== END_OF_CHAIN && next !== FREE_SECTOR;
  ) {
    if (seenDifat.has(next)) throw damaged();
    seenDifat.add(next);
    const difat = sector(next);
    for (let at = 0; at < entriesPerSector - 1 && fatSectors.length < fatSectorCount; at += 1) {
      fatSectors.push(difat.readUInt32LE(at * 4));
    }
    next = difat.readUInt32LE((entriesPerSector - 1) * 4);
  }
  if (fatSectors.length < fatSectorCount) throw damaged();
  const fat = Buffer.concat(fatSectors.map(sector));
  const nextSector = (index: number): number => {
    if (index * 4 + 4 > fat.length) throw damaged();
    return fat.readUInt32LE(index * 4);
  };

  // The directory: a chain of sectors of 128-byte entries.
  const directory: Buffer[] = [];
  const seen = new Set<number>();
  for (let next = bytes.readUInt32LE(0x30); next !== END_OF_CHAIN; next = nextSector(next)) {
    if (seen.has(next)) throw damaged();
    seen.add(next);
    directory.push(sector(next));
  }
  const entries = Buffer.concat(directory);
  const entryCount = Math.floor(entries.length / DIRECTORY_ENTRY_BYTES);
  const entry = (index: number): Buffer => {
    if (index >= entryCount) throw damaged();
    return entries.subarray(index * DIRECTORY_ENTRY_BYTES, (index + 1) * DIRECTORY_ENTRY_BYTES);
  };
  const root = entry(0);
  if (root.readUInt8(0x42) !== TYPE_ROOT) throw damaged();

  // The root's children: a tree reached from its child through left and right siblings.
  const pending = [root.readUInt32LE(0x4c)];
  const visited = new Set<number>();
  while (pending.length > 0) {
    const index = pending.pop() as number;
    if (index === NO_STREAM) continue;
    if (visited.has(index)) throw damaged();
    visited.add(index);
    const child = entry(index);
    const nameBytes = child.readUInt16LE(0x40);
    if (nameBytes > 64 || nameBytes % 2 !== 0) throw damaged();
    const name = child.toString('utf16le', 0, Math.max(0, nameBytes - 2));
    if (child.readUInt8(0x42) === TYPE_STREAM && name === 'EncryptedPackage') return true;
    pending.push(child.readUInt32LE(0x44), child.readUInt32LE(0x48));
  }
  return false;
}
